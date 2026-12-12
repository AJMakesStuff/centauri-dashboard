"""Disk-backed, temporary MJPEG replay. No cloud or third-party dependencies."""
import http.client
import hashlib
import ipaddress
import socket
import struct
import tempfile
import threading
import time
from urllib.parse import quote, urlsplit

MAX_BYTES = 2 * 1024**3
REPLAY_FPS = 6
MAX_CAPTURES = 4
MAX_SESSIONS = 8
sessions = {}
lock = threading.RLock()


def camera_target(url):
    parsed = urlsplit(url)
    if parsed.scheme != 'http' or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('Replay requires an HTTP LAN MJPEG camera URL')
    address = socket.gethostbyname(parsed.hostname)
    ip = ipaddress.ip_address(address)
    if not ip.is_private or ip.is_loopback or ip.is_unspecified or ip.is_multicast or ip.is_link_local:
        raise ValueError('Replay requires a private LAN camera address')
    path = (parsed.path or '/') + ('?' + parsed.query if parsed.query else '')
    # http.client only sends ASCII request lines; keep existing escapes and encode the rest.
    return address, parsed.port or 80, quote(path, safe="!#$%&'()*+,/:;=?@[]")


class Recording:
    def __init__(self, target):
        # Unbuffered, so a full disk is reported by the write that hits it.
        self.file = tempfile.TemporaryFile(prefix='print-replay-', buffering=0)
        self.full = False
        self.frames = []
        self.size = 0
        self.updated = time.monotonic()
        self.started = self.updated
        self.closed = False
        self.completed = False
        self.capture_stop = threading.Event()
        self.error = ''
        self.guard = threading.RLock()
        self.target = target

    def close(self):
        with self.guard:
            self.capture_stop.set()
            self.closed = True
            self.frames.clear()
            self.file.close()

    def append(self, frame, now):
        with self.guard:
            if self.closed:
                return False
            if self.size + len(frame) > MAX_BYTES:
                self.full = True
                self.error = 'Local replay storage limit reached (2 GiB). Earlier footage remains available.'
                return False
            try:
                self.file.seek(self.size)
                remaining = memoryview(frame)
                while remaining:
                    written = self.file.write(remaining)
                    if not written:
                        raise OSError('No space left for replay')
                    remaining = remaining[written:]
            except OSError:
                self.full = True
                self.error = 'Local replay storage is full. Earlier footage remains available.'
                return False
            self.frames.append((self.size, len(frame), now - self.started))
            self.size += len(frame)
            return True

    def capturing(self):
        return not (self.closed or self.full or self.capture_stop.is_set())

    def start_capture(self):
        self.capture_stop = threading.Event()
        threading.Thread(target=self.capture, args=(self.capture_stop,), daemon=True).start()

    def frame(self, index):
        with self.guard:
            return self.frame_at(self.frames[index])

    def frame_at(self, entry):
        with self.guard:
            self.file.seek(entry[0])
            return self.file.read(entry[1])

    def capture(self, capture_stop):
        while not capture_stop.is_set():
            connection = http.client.HTTPConnection(self.target[0], self.target[1], timeout=10)
            try:
                connection.request('GET', self.target[2])
                response = connection.getresponse()
                if response.status != 200:
                    raise OSError('Camera refused connection')
                buffer = b''
                last = 0
                while not capture_stop.is_set():
                    chunk = response.read1(65536)
                    if not chunk:
                        raise OSError('Camera stream ended')
                    buffer += chunk
                    while True:
                        start = buffer.find(b'\xff\xd8')
                        end = buffer.find(b'\xff\xd9', max(0, start + 2))
                        if start < 0 or end < 0:
                            break
                        frame, buffer = buffer[start:end + 2], buffer[end + 2:]
                        now = time.monotonic()
                        if now - last >= 1 / REPLAY_FPS:
                            with self.guard:
                                if capture_stop.is_set() or not self.append(frame, now):
                                    return
                            self.error = ''
                            last = now
                    if len(buffer) > 8 * 1024**2:
                        raise OSError('Camera did not provide valid MJPEG frames')
            except (OSError, ValueError, http.client.HTTPException):
                with self.guard:
                    if capture_stop.is_set():
                        return
                    self.error = 'Camera unavailable; retrying local recording.'
            finally:
                connection.close()
            for _ in range(20):
                if capture_stop.is_set():
                    return
                time.sleep(0.1)


def capture_slot_free(token):
    return sum(item.capturing() for key, item in sessions.items() if key != token) < MAX_CAPTURES


def make_room(token):
    """Enforce capture and retention limits before a new recording is added."""
    others = [(key, item) for key, item in sessions.items() if key != token]
    if not capture_slot_free(token):
        raise ValueError('Too many local replay sessions')
    if len(others) >= MAX_SESSIONS:
        idle = [pair for pair in others if not pair[1].capturing()]
        oldest = min(idle, key=lambda pair: pair[1].updated)[0]
        sessions.pop(oldest).close()


def update(token, url, active, job='', delete=False, printer=''):
    if not isinstance(url, str) or len(url) > 2048:
        raise ValueError('Invalid camera URL')
    if not isinstance(job, str) or len(job) > 1024:
        raise ValueError('Invalid job name')
    if printer:
        token = hashlib.sha256(printer.encode()).hexdigest()[:32]
    target = None
    if active and not delete:
        with lock:
            current = sessions.get(token)
            changed = current is None or current.completed or current.url != url or current.job != job
        # DNS can be slow, so resolve without blocking playback and other printers.
        if changed:
            target = camera_target(url)
    with lock:
        recording = sessions.get(token)
        if delete:
            recording = sessions.pop(token, None)
            if recording:
                recording.close()
            return {'id': token, 'frames': 0, 'recording': False}
        if active and (recording is None or recording.completed or recording.job != job):
            target = target or camera_target(url)
            make_room(token)
            if recording:
                sessions.pop(token).close()
            recording = Recording(target)
            recording.url = url
            recording.job = job
            sessions[token] = recording
            recording.start_capture()
        elif active and recording.url != url:
            # Same print through a different camera address: keep the footage.
            target = target or camera_target(url)
            recording.url = url
            if target != recording.target:
                with recording.guard:
                    # Stop the old stream; capture restarts below if a slot is free.
                    recording.capture_stop.set()
                    recording.target = target
        if recording is None:
            return {'id': token, 'frames': 0, 'recording': False}
        recording.updated = time.monotonic()
        with recording.guard:
            if not active:
                recording.completed = True
                recording.capture_stop.set()
                if not recording.full:
                    recording.error = ''
            elif recording.capture_stop.is_set() and not (recording.closed or recording.full):
                # Resuming an expired capture must respect the same limit as starting one.
                if capture_slot_free(token):
                    recording.start_capture()
                else:
                    recording.error = 'Too many local replay sessions are recording.'
            return {'id': token, 'frames': len(recording.frames), 'seconds': recording.frames[-1][2] if recording.frames else 0,
                    'error': recording.error, 'recording': active and not recording.closed}


def jpeg_size(frame):
    """Read (width, height) from a JPEG's start-of-frame marker."""
    i = 2
    while i + 9 < len(frame):
        if frame[i] != 0xFF:
            i += 1
            continue
        marker = frame[i + 1]
        if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7 or marker == 0xFF:
            i += 1 if marker == 0xFF else 2
            continue
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            return int.from_bytes(frame[i + 7:i + 9], 'big'), int.from_bytes(frame[i + 5:i + 7], 'big')
        i += 2 + int.from_bytes(frame[i + 2:i + 4], 'big')
    return 640, 480


def export_avi(token):
    """Return (length, chunks) for a finished recording as an MJPEG AVI, or raise."""
    with lock:
        recording = sessions[token]
        if not recording.completed:
            raise ValueError('Replay is still recording')
        with recording.guard:
            frames = list(recording.frames)
    if not frames:
        raise ValueError('Replay is empty')
    width, height = jpeg_size(recording.frame_at(frames[0]))
    count = len(frames)
    pad = lambda n: n + (n & 1)
    movi = 4 + sum(8 + pad(size) for _, size, _ in frames)
    hdrl = 192
    riff = 4 + (8 + hdrl) + (8 + movi) + (8 + 16 * count)
    biggest = max(size for _, size, _ in frames)
    le = lambda fmt, *values: struct.pack('<' + fmt, *values)
    header = b''.join([
        b'RIFF', le('I', riff), b'AVI ',
        b'LIST', le('I', hdrl), b'hdrl',
        b'avih', le('I', 56), le('14I', 1000000 // REPLAY_FPS, biggest * REPLAY_FPS, 0, 0x10, count, 0, 1,
                                  biggest, width, height, 0, 0, 0, 0),
        b'LIST', le('I', 116), b'strl',
        b'strh', le('I', 56), b'vidsMJPG', le('IHHIIIIIIiIhhhh', 0, 0, 0, 0, 1, REPLAY_FPS, 0, count, biggest, -1, 0,
                                                0, 0, width, height),
        b'strf', le('I', 40), le('IiiHH', 40, width, height, 1, 24), b'MJPG', le('5I', width * height * 3, 0, 0, 0, 0),
        b'LIST', le('I', movi), b'movi',
    ])
    index = bytearray(b'idx1' + le('I', 16 * count))
    offset = 4
    for _, size, _ in frames:
        index += b'00dc' + le('III', 0x10, offset, size)
        offset += 8 + pad(size)

    def chunks():
        yield header
        for entry in frames:
            data = recording.frame_at(entry)
            yield b'00dc' + le('I', len(data)) + data + (b'\0' if len(data) & 1 else b'')
        yield bytes(index)
    return 8 + riff, chunks()


def expire_captures():
    with lock:
        for recording in sessions.values():
            if time.monotonic() - recording.updated > 90:
                with recording.guard:
                    recording.capture_stop.set()


def reap():
    while True:
        time.sleep(5)
        expire_captures()


threading.Thread(target=reap, daemon=True).start()
