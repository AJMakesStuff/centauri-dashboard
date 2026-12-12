const $ = id => document.getElementById(id);
// Damaged or unavailable browser storage must not stop the dashboard from loading.
function readStoredSettings() {
  try {
    const value = JSON.parse(localStorage.getItem('dashboard') || '{}');
    return value && typeof value === 'object' ? value : {};
  } catch { return {}; }
}
const saved = readStoredSettings();
const connectionFields = ['printerIp', 'serialNumber', 'cameraUrl', 'accessCode', 'cameraDual'];
saved.printerModel = saved.printerModel === 'cc2' ? 'cc2' : 'cc1';
if (!saved.profiles || typeof saved.profiles !== 'object') saved.profiles = {};
// Recent versions saved edits only at the top level; preserve those edits on migration.
saved.profiles[saved.printerModel] = Object.fromEntries(connectionFields.map(key =>
  [key, saved[key] ?? saved.profiles[saved.printerModel]?.[key] ?? '']));
const embeddedModel = typeof location !== 'undefined'
  ? new URLSearchParams(location.search).get('printer') : null;
const embedded = ['cc1', 'cc2'].includes(embeddedModel);
if (embedded) saved.printerModel = embeddedModel;
Object.assign(saved, Object.fromEntries(connectionFields.map(key =>
  [key, saved.profiles[saved.printerModel]?.[key] || ''])));
let bothView = false;
function persistSettings(setting) {
  // Each view owns one profile. Merge writes so another live view's edits survive.
  const latest = readStoredSettings();
  saved.profiles = {
    ...saved.profiles, ...latest.profiles,
    [saved.printerModel]: saved.profiles[saved.printerModel]
  };
  const next = embedded ? { ...latest, profiles: saved.profiles } : saved;
  if (embedded && latest.printerModel === saved.printerModel) {
    for (const key of connectionFields) next[key] = saved[key];
  }
  if (setting) next[setting] = saved[setting];
  try { localStorage.setItem('dashboard', JSON.stringify(next)); }
  catch { /* Keep working with in-memory settings when storage is full or disabled. */ }
}
function closeBothView(preserveReplay = false) {
  if (!bothView) return;
  for (const frame of $('bothPrinters').querySelectorAll('iframe')) {
    try { frame.contentWindow?.stopConnection(preserveReplay); } catch { /* File origins may be isolated. */ }
    frame.remove();
  }
  Object.assign(saved, readStoredSettings());
  bothView = false;
  $('bothPrinters').hidden = true;
  document.querySelector('.shell').classList.remove('both-view');
  saved.viewMode = 'single';
}
function showBothPrinters() {
  if (embedded || bothView || !profileReady('cc1') || !profileReady('cc2')) return;
  stopConnection();
  stopPrinterCamera(); stopLocalCamera();
  bothView = true;
  saved.viewMode = 'both';
  persistSettings();
  document.querySelector('.shell').classList.add('both-view');
  $('bothPrinters').hidden = false;
  for (const model of ['cc1', 'cc2']) {
    const frame = document.createElement('iframe');
    frame.title = `${model.toUpperCase()} live printer dashboard`;
    frame.allow = 'fullscreen';
    frame.src = `dashboard.html?printer=${model}`;
    $('bothPrinters').append(frame);
  }
  updatePrinterSwitch();
}
let settingsDrafts, editingModel;
function saveActiveProfile() {
  saved.profiles[saved.printerModel] = Object.fromEntries(connectionFields.map(key => [key, saved[key] || '']));
  persistSettings();
}
function profileReady(model) {
  const profile = saved.profiles[model];
  return Boolean(profile?.printerIp && (model !== 'cc2' || (profile.serialNumber && profile.accessCode)));
}
function updatePrinterSwitch() {
  $('printerSwitch').hidden = embedded || (!bothView && !(profileReady('cc1') && profileReady('cc2')));
  $('switchCC1').disabled = !profileReady('cc1');
  $('switchCC2').disabled = !profileReady('cc2');
  $('switchBoth').disabled = !profileReady('cc1') || !profileReady('cc2');
  $('switchCC1').setAttribute('aria-pressed', String(!bothView && saved.printerModel === 'cc1'));
  $('switchBoth').setAttribute('aria-pressed', String(bothView));
  $('switchCC2').setAttribute('aria-pressed', String(!bothView && saved.printerModel === 'cc2'));
}
function selectPrinter(model) {
  if (embedded || !profileReady(model) || (!bothView && saved.printerModel === model)) return;
  closeBothView();
  cancelSerialProbe(true);
  stopConnection();
  settingsPendingClose = false;
  saveActiveProfile();
  saved.printerModel = model;
  for (const key of connectionFields) saved[key] = saved.profiles[model][key] || '';
  saveActiveProfile();
  retryDelay = 1500;
  updatePrinterSwitch();
  connect();
}
let socket, reconnectTimer, discoveryTimer, heartbeatTimer, connectTimer, connectionVersion = 0, retryDelay = 1500, currentLightOn = false;
// Liveness tracking: a link that dies without a close frame (Wi-Fi drop, printer reboot, laptop sleep)
// otherwise stays "open" forever and the dashboard silently freezes.
let lastMessageAt = 0, lastPingAt = 0, missedPings = 0, retrying = false;
// On a congested link the printer can go quiet for ~30 seconds and then answer everything at once.
// Reconnecting then only adds load, so wait for about a minute of silence before giving up.
const MAX_MISSED_HEARTBEATS = 4;
const CONNECT_TIMEOUT = 12000;
// Connection diagnostics. Filter the browser console by "[Centauri" to follow a session.
function logConnection(level, message, ...details) {
  try { console[level](`[Centauri ${String(saved.printerModel || '').toUpperCase()}] ${new Date().toLocaleTimeString()} ${message}`, ...details); } catch { }
}
const states = { 0: 'Idle', 1: 'Printing', 2: 'Transferring', 3: 'Calibrating', 4: 'Testing' };
let controlsConnected = false, printStatus = null, activePrint = false, pendingControl;
const deviceControls = {
  nozzle: { label: 'Nozzle', max: 320, field: 'TempTargetNozzle' },
  bed: { label: 'Bed', max: 110, field: 'TempTargetHotbed' },
  modelFan: { label: 'Part fan', max: 100, fan: 'ModelFan' },
  auxFan: { label: 'Auxiliary fan', max: 100, fan: 'AuxiliaryFan' },
  boxFan: { label: 'Chamber fan', max: 100, fan: 'BoxFan' }
};
let pendingDevice, devicePrintActive = false;
// Targets typed but not yet sent must survive status updates after the field loses focus.
const editedSettings = new Set();
// Last value the printer reported for each control, restored when an edit is cancelled with Escape.
const reportedSettings = new Map();
function deviceControlLocked(control) {
  return Boolean(devicePrintActive && (control.fan ? saved.lockFansDuringPrint : saved.lockTemperaturesDuringPrint));
}
function updateDeviceControls() {
  const ready = controlsConnected && socket?.readyState === WebSocket.OPEN && !pendingDevice;
  for (const key of Object.keys(deviceControls)) {
    const locked = deviceControlLocked(deviceControls[key]);
    for (const suffix of ['Setting', 'Apply', 'Off']) {
      $(key + suffix).disabled = !ready || locked;
      $(key + suffix).title = locked ? (deviceControls[key].fan ? 'Fan' : 'Temperature') + ' controls are locked during a print. Change this in Settings.' : '';
    }
  }
}
function setDeviceControl(key, value) {
  if (!controlsConnected || socket?.readyState !== WebSocket.OPEN || pendingDevice) return;
  const control = deviceControls[key];
  if (!control || deviceControlLocked(control)) return;
  if (String(value).trim() === '' || !Number.isInteger(Number(value)) || Number(value) < 0 || Number(value) > control.max) {
    show('deviceControlStatus', 'Enter a whole number from 0 to ' + control.max + ' for ' + control.label.toLowerCase() + '.');
    return;
  }
  value = Number(value);
  markEdited(key, false);
  const request = message(403, control.fan ? { TargetFanSpeed: { [control.fan]: value } } : { [control.field]: value });
  pendingDevice = { id: request.Data.RequestID, label: control.label };
  show('deviceControlStatus', control.label + ': ' + value + (control.fan ? '%' : '°C') + ' requested…');
  updateDeviceControls();
  pendingDevice.timer = setTimeout(() => {
    pendingDevice = undefined;
    show('deviceControlStatus', 'No confirmation received. Check printer status before retrying.');
    updateDeviceControls();
  }, 15000);
  try { socket.send(JSON.stringify(request)); }
  catch {
    clearTimeout(pendingDevice.timer);
    pendingDevice = undefined;
    show('deviceControlStatus', 'Command could not be sent. Reconnect and try again.');
    updateDeviceControls();
  }
}
function handleDeviceResponse(raw) {
  const response = raw.Data;
  if (!pendingDevice || response?.RequestID !== pendingDevice.id || response.Data?.Ack == null) return;
  const { label, timer } = pendingDevice;
  clearTimeout(timer);
  pendingDevice = undefined;
  show('deviceControlStatus', Number(response.Data.Ack) === 0 ? label + ' accepted. Waiting for updated printer status.' : label + ' rejected by printer (code ' + response.Data.Ack + ').');
  updateDeviceControls();
  send(0, {});
}
// Each tile's "Target" box: shows the printer's target until edited, then Set replaces Off.
function markEdited(key, edited) {
  if (edited) editedSettings.add(key); else editedSettings.delete(key);
  $(key + 'Form').classList.toggle('edited', edited);
}
for (const key of Object.keys(deviceControls)) {
  $(key + 'Form').onsubmit = event => { event.preventDefault(); setDeviceControl(key, $(key + 'Setting').value); };
  $(key + 'Off').onclick = () => setDeviceControl(key, 0);
  $(key + 'Setting').oninput = () => markEdited(key, $(key + 'Setting').value !== '');
  $(key + 'Setting').onkeydown = event => {
    if (event.key === 'Escape') { markEdited(key, false); $(key + 'Setting').value = reportedSettings.get(key) ?? ''; }
  };
}
function updatePrintControls() {
  const ready = controlsConnected && socket?.readyState === WebSocket.OPEN && !pendingControl;
  $('resumePrint').disabled = !ready || !activePrint || printStatus !== 6;
  $('pausePrint').disabled = !ready || !activePrint || [5, 6, 7, 12].includes(printStatus);
  $('stopPrint').disabled = !ready || !activePrint || printStatus === 7;
}
function resetPrintControls(connected) {
  controlsConnected = connected;
  devicePrintActive = false;
  reportedSettings.clear();
  clearTimeout(pendingDevice?.timer);
  pendingDevice = undefined;
  updateDeviceControls();
  show('deviceControlStatus', connected ? 'Ready. Choose a target to apply.' : 'Connect to control your printer.');
  for (const key of Object.keys(deviceControls)) {
    $(key + 'Setting').value = '';
    markEdited(key, false);
    if (deviceControls[key].fan) show(key, '—');
  }
  printStatus = null;
  activePrint = false;
  clearTimeout(pendingControl?.timer);
  pendingControl = undefined;
  show('printControlStatus', '');
  updatePrintControls();
}
function controlPrint(cmd, buttonId, label, data = {}) {
  if ($(buttonId).disabled || socket?.readyState !== WebSocket.OPEN) return;
  const request = message(cmd, data);
  pendingControl = { id: request.Data.RequestID, label };
  show('printControlStatus', `${label} requested…`);
  updatePrintControls();
  pendingControl.timer = setTimeout(() => {
    pendingControl = undefined;
    show('printControlStatus', 'No confirmation received. Check printer status before retrying.');
    updatePrintControls();
  }, 10000);
  try { socket.send(JSON.stringify(request)); }
  catch {
    clearTimeout(pendingControl.timer);
    pendingControl = undefined;
    show('printControlStatus', 'Command could not be sent. Reconnect and try again.');
    updatePrintControls();
  }
}
function handlePrintResponse(raw) {
  const response = raw.Data;
  if (!pendingControl || response?.RequestID !== pendingControl.id || response.Data?.Ack == null) return;
  const { label, timer } = pendingControl;
  clearTimeout(timer);
  pendingControl = undefined;
  show('printControlStatus', Number(response.Data.Ack) === 0 ? `${label} accepted. Waiting for updated printer status.` : `${label} rejected by printer (code ${response.Data.Ack}).`);
  updatePrintControls();
  send(0, {});
}
const show = (id, value) => $(id).textContent = value ?? '—';
const degrees = value => value != null && Number.isFinite(Number(value)) ? `${Math.round(Number(value))}°` : '—';
const duration = value => {
  if (!Number.isFinite(value) || value <= 0) return '—';
  // Round up once, so the minutes can never read 60.
  const total = Math.ceil(value / 60), hours = Math.floor(total / 60), minutes = total % 60;
  return hours ? `${hours}h ${minutes}m` : `${minutes}m`;
};
const finishTime = secondsLeft => {
  if (!Number.isFinite(secondsLeft) || secondsLeft <= 0) return '—';
  const now = new Date(), finish = new Date(Date.now() + secondsLeft * 1000);
  const time = finish.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).toLowerCase();
  if (finish.toDateString() === now.toDateString()) return time;
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (finish.toDateString() === tomorrow.toDateString()) return `tomorrow ${time}`;
  return `${finish.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} ${time}`;
};
function setConnection(message, connected = false) {
  resetPrintControls(connected);
  $('connection').innerHTML = connected ? '' : `<b>Offline.</b> ${message}`;
  $('connection').parentElement.hidden = connected;
  $('liveBadge').classList.toggle('online', connected);
  $('lightToggle').disabled = !connected;
  $('liveText').textContent = connected ? 'CONNECTED, SHOWING LIVE FEED' : 'OFFLINE';
}
function updateLightState(on) { currentLightOn = Boolean(on); $('lightToggle').setAttribute('aria-pressed', String(currentLightOn)); }
function requestId() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // LAN HTTP pages lack randomUUID; getRandomValues also works outside secure contexts.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function message(cmd, data = {}) { const id = requestId(); return { Id: id, Data: { Cmd: cmd, Data: data, RequestID: id, serialNumber: saved.serialNumber, TimeStamp: Math.floor(Date.now() / 1000), From: 0 }, Topic: `sdcp/request/${saved.serialNumber}` }; }
function send(cmd, data, target = socket) { if (target?.readyState === WebSocket.OPEN) target.send(JSON.stringify(message(cmd, data))); }
// An idle CC1 pushes nothing and ignores "ping", so its heartbeat asks for status (Cmd 0), which it
// always answers. CC2's "ping" already queues a status request.
function sendHeartbeat(target) {
  lastPingAt = Date.now();
  logConnection('info', saved.printerModel === 'cc2' ? 'Heartbeat sent (ping + status request).' : 'Heartbeat sent (status request).');
  try {
    target.send('ping');
    if (saved.printerModel !== 'cc2') send(0, {}, target);
  } catch { target.onlost?.(); }
}
function normalizeUrl(url) { return /^https?:\/\//i.test(url) ? url : `http://${url}`; }
// A camera URL of "local:" or "local:<deviceId>" selects a camera attached to this computer.
const isLocalCamera = url => /^local:/i.test(url || '');
// Printer camera streams drop now and then (Wi-Fi, the printer restarting its streamer, too many
// viewers). Keep retrying with backoff instead of leaving the feed dark until the next reconnect.
let printerCameraUrl = '', cameraRetryTimer, cameraRetryDelay = 2000, cameraPaused = false, cameraPauseTimer;
// The camera stream (~150 KB/s on a CC1) shares the printer's Wi-Fi with its status messages, and on
// a weak link it can hold them up for 30 seconds or more. A tab nobody is looking at doesn't need it.
const CAMERA_PAUSE_DELAY = 10000;
const pageHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
function showPrinterCamera(url) {
  clearTimeout(cameraRetryTimer); cameraRetryTimer = undefined; cameraRetryDelay = 2000;
  printerCameraUrl = normalizeUrl(url);
  const img = $('camera'); img.hidden = false;
  cameraPaused = pageHidden();
  if (cameraPaused) img.removeAttribute('src'); else img.src = printerCameraUrl;
}
function pausePrinterCamera() {
  if (!printerCameraUrl || cameraPaused) return;
  clearTimeout(cameraRetryTimer); cameraRetryTimer = undefined;
  cameraPaused = true;
  logConnection('info', 'Tab is in the background; pausing the camera to free up the printer\'s Wi-Fi.');
  $('camera').removeAttribute('src');
}
function stopPrinterCamera() {
  clearTimeout(cameraRetryTimer); cameraRetryTimer = undefined; cameraRetryDelay = 2000;
  printerCameraUrl = ''; cameraPaused = false;
  $('camera').removeAttribute('src');
}
function reloadPrinterCamera(reason) {
  clearTimeout(cameraRetryTimer); cameraRetryTimer = undefined;
  if (!printerCameraUrl) return;
  logConnection('info', `Reloading camera (${reason}).`);
  // A fresh query string forces a new request rather than the browser's copy of the dead stream.
  $('camera').src = `${printerCameraUrl}${printerCameraUrl.includes('?') ? '&' : '?'}_reload=${Date.now()}`;
}
const mediaDevices = () => (typeof navigator !== "undefined" ? navigator.mediaDevices : undefined);
let localStream = null, localCameraToken = 0;
// Dual view shows the printer camera beside the local one. It only applies when the local camera is the source.
const dualCameraActive = () => isLocalCamera(saved.cameraUrl) && saved.cameraDual === '1';
const defaultPrinterCameraUrl = () => `${saved.printerIp}:${saved.printerModel === 'cc2' ? '8080/?action=stream' : '3031/video'}`;
// In fullscreen dual view the "pip" feed is the small corner box; the other fills the screen.
function applyDualRoles() {
  const swapped = $('cameraFrame')?.classList.contains('swapped');
  $('camera').classList.toggle('pip', Boolean(swapped));
  $('cameraLocal').classList.toggle('pip', !swapped);
  if (typeof placePip === 'function') placePip();
}
function setDualLayout(on) {
  const frame = $('cameraFrame'); if (!frame) return;
  frame.classList.toggle('dual', on);
  for (const id of ['camera', 'cameraLocal']) $(id).classList.remove('pip');
  if (on) applyDualRoles(); else placePip();
}
function swapDualCameras() {
  const frame = $('cameraFrame');
  if (!frame?.classList.contains('dual')) return;
  frame.classList.toggle('swapped');
  applyDualRoles();
}
// The small box sits in the bottom-right corner on desktop, and bottom-centre on narrow screens.
const PIP_CENTER = { x: 0.5, y: 1 }, PIP_CORNER = { x: 1, y: 1 };
const pipAnchor = () => (globalThis.innerWidth ?? 1000) > 720 ? PIP_CORNER : PIP_CENTER;
const pipInsets = () => ({ top: 84, side: 12, bottom: 16 });
function placePip() {
  const frame = $('cameraFrame'); if (!frame) return;
  const clear = () => { for (const el of [$('camera'), $('cameraLocal'), $('cameraSwap')]) if (el.style) el.style.left = el.style.top = el.style.right = el.style.bottom = ''; };
  if (typeof frame.querySelector !== 'function') return clear();
  const pip = frame.querySelector(':scope > .pip');
  const main = frame.querySelector(':scope > :is(img, video):not(.pip)');
  if (!pip || !main || main.hidden || !document.fullscreenElement || !frame.classList.contains('dual')) return clear();
  for (const el of [$('camera'), $('cameraLocal')]) if (el !== pip) { el.style.left = el.style.top = el.style.right = el.style.bottom = ''; }
  const fw = frame.clientWidth, fh = frame.clientHeight, pw = pip.offsetWidth, ph = pip.offsetHeight, m = pipInsets();
  const minX = m.side, maxX = Math.max(minX, fw - pw - m.side), minY = m.top, maxY = Math.max(minY, fh - ph - m.bottom);
  const anchor = pipAnchor();
  const left = minX + anchor.x * (maxX - minX), top = minY + anchor.y * (maxY - minY);
  Object.assign(pip.style, { left: `${left}px`, top: `${top}px`, right: 'auto', bottom: 'auto' });
  Object.assign($('cameraSwap').style, { left: `${left + pw - 38}px`, top: `${top + 6}px`, right: 'auto', bottom: 'auto' });
}
addEventListener('resize', placePip);
document.addEventListener('fullscreenchange', () => requestAnimationFrame(placePip));
// Feeds appear, disappear and resize on their own (late-loading second camera, reconnect after saving settings),
// and each of those clears or invalidates the inline corner position, so re-place whenever they change.
{
  const frame = $('cameraFrame');
  if (frame && typeof MutationObserver === 'function') {
    new MutationObserver(() => placePip()).observe(frame, { subtree: true, attributes: true, attributeFilter: ['hidden', 'class'] });
  }
  if (frame && typeof ResizeObserver === 'function') {
    const resizeObserver = new ResizeObserver(() => placePip());
    for (const el of [frame, $('camera'), $('cameraLocal')]) if (el) resizeObserver.observe(el);
  }
}
$('cameraSwap').onclick = e => { e.stopPropagation(); swapDualCameras(); };
for (const id of ['camera', 'cameraLocal']) $(id).addEventListener('click', e => {
  if (e.currentTarget.classList.contains('pip') && document.fullscreenElement) swapDualCameras();
});
function stopLocalCamera() {
  localCameraToken++;
  localStream?.getTracks().forEach(track => track.stop());
  localStream = null;
  const video = $('cameraLocal');
  if (video) { video.srcObject = null; video.hidden = true; }
  setDualLayout(false);
}
function showCameraError(text, keepPrinter = false) {
  if (!keepPrinter) $('camera').hidden = true;
  if ($('cameraLocal')) $('cameraLocal').hidden = true;
  // In dual view a working printer camera stays up beside a failed local one.
  $('cameraEmpty').hidden = keepPrinter && !$('camera').hidden;
  $('cameraOfflineMessage').textContent = text;
  placePip();
}
async function startLocalCamera(url) {
  stopLocalCamera();
  const token = localCameraToken;
  const dual = dualCameraActive();
  setDualLayout(dual);
  const printerImg = $('camera');
  if (dual && saved.printerIp) { showPrinterCamera(defaultPrinterCameraUrl()); $('cameraEmpty').hidden = true; }
  else { printerImg.removeAttribute('src'); printerImg.hidden = true; }
  if (!mediaDevices()?.getUserMedia) {
    showCameraError('Local cameras need a secure page. Open the dashboard at http://localhost:8080 instead of the LAN address.', dual);
    return;
  }
  const deviceId = url.slice(6).trim();
  try {
    const stream = await mediaDevices().getUserMedia({ video: deviceId ? { deviceId: { exact: deviceId } } : true, audio: false });
    if (token !== localCameraToken) { stream.getTracks().forEach(track => track.stop()); return; }
    localStream = stream;
    stream.getTracks().forEach(track => {
      track.onended = () => {
        if (token === localCameraToken) showCameraError('Local camera disconnected. Reconnect it, then save Settings to restart it.', dual);
      };
    });
    const video = $('cameraLocal');
    video.srcObject = stream; video.hidden = false; $('cameraEmpty').hidden = true;
    video.play?.().catch(() => {});
    populateCameraDevices();
  } catch (error) {
    if (token !== localCameraToken) return;
    showCameraError(error?.name === 'NotAllowedError' ? 'Camera access was blocked. Allow camera access for this site in your browser.'
      : 'Local camera unavailable. Check that it is connected and not in use by another app.', dual);
  }
}
function startCamera(url) {
  if (!url) return;
  if (isLocalCamera(url)) { startLocalCamera(url); return; }
  stopLocalCamera();
  showPrinterCamera(url); $('cameraEmpty').hidden = true;
}
async function populateCameraDevices() {
  const select = $('cameraDevice');
  if (!select || !mediaDevices()?.enumerateDevices) return;
  let devices = [];
  try { devices = (await mediaDevices().enumerateDevices()).filter(device => device.kind === 'videoinput'); } catch { return; }
  select.replaceChildren(new Option('Default camera', 'local:'));
  devices.forEach((device, index) => select.add(new Option(device.label || `Camera ${index + 1}`, `local:${device.deviceId}`)));
  syncCameraPicker();
}
function syncCameraPicker() {
  const source = $('cameraSource'), device = $('cameraDevice'); if (!source || !device) return;
  const value = $('cameraUrl').value.trim(), local = isLocalCamera(value);
  if (local && !Array.from(device.options || []).some(option => option.value === value) && device.add) device.add(new Option('Saved camera', value));
  source.value = local ? 'local' : 'printer';
  if (local) device.value = value;
  for (const id of ['cameraDeviceLabel', 'cameraDevice']) $(id).hidden = !local;
  for (const id of ['cameraUrlLabel', 'cameraUrl']) $(id).hidden = local;
  // Dual view is only offered with a local camera; clear it otherwise so it can't linger.
  if (!local) $('cameraDual').value = '';
  $('cameraDualRow').hidden = !local;
  $('cameraDualToggle').checked = local && $('cameraDual').value === '1';
}
function updateStatus(raw) {
  const s = [raw.Status, raw.Data?.Status, raw.Data?.Data?.Status, raw.Data?.Data, raw.Data, raw].find(value => value && typeof value === 'object' && ('PrintInfo' in value || 'CurrentStatus' in value || 'TempOfNozzle' in value || 'TempOfHotbed' in value || 'CurrentFanSpeed' in value));
  if (!s) return;
  const info = s.PrintInfo || {};
  const total = Number(info.TotalTicks), current = Number(info.CurrentTicks);
  const machineCode = Number(Array.isArray(s.CurrentStatus) ? s.CurrentStatus[0] : s.CurrentStatus);
  const printCode = info.Status == null ? null : Number(info.Status);
  // Only actual print reports drive recording; connection resets are not job endings.
  const printInProgress = ![0, 8, 9].includes(printCode) && (machineCode === 1 || [1, 2, 3, 4, 5, 6, 7, 10, 12].includes(printCode));
  if (info.Status != null && typeof window !== 'undefined' && window.printReplay) {
    // Replay is recorded server-side from an HTTP stream, so it can't capture a local camera.
    // Stay silent during a print: reporting "not recording" would end the replay that
    // another browser is capturing for this printer.
    if (!(printInProgress && isLocalCamera(saved.cameraUrl))) {
      window.printReplay.update(printInProgress, printerCameraUrl || normalizeUrl(saved.cameraUrl || defaultPrinterCameraUrl()), info.Filename || '', saved.printerModel, saved.printerIp);
    }
  }
  const hasActiveJob = Boolean(info.Filename) && printInProgress;
  if (s.PrintInfo || 'CurrentStatus' in s) {
    printStatus = printCode;
    activePrint = hasActiveJob;
    if (printInProgress && !devicePrintActive) for (const key of Object.keys(deviceControls)) markEdited(key, false);
    devicePrintActive = printInProgress;
    updateDeviceControls();
    updatePrintControls();
  }
  // Fans report only their current speed, which is also what the fan tile's target shows.
  for (const [key, control] of Object.entries(deviceControls)) {
    const value = control.fan ? s.CurrentFanSpeed?.[control.fan] : s[control.field];
    if (value == null || !Number.isFinite(Number(value))) continue;
    const reported = String(Math.round(Number(value)));
    const input = $(key + 'Setting');
    if (control.fan) show(key, reported + '%');
    reportedSettings.set(key, reported);
    const editing = document.activeElement === input || editedSettings.has(key);
    if (deviceControlLocked(control) || !editing) {
      input.value = reported;
      markEdited(key, false);
    }
  }
  const reportedProgress = info.Progress == null ? NaN : Number(info.Progress);
  const percent = hasActiveJob && Number.isFinite(reportedProgress) ? Math.max(0, Math.min(100, Math.round(reportedProgress))) : hasActiveJob && total > 0 && Number.isFinite(current) ? Math.max(0, Math.min(100, Math.round(current / total * 100))) : null;
  show('machineStatus', hasActiveJob ? ({ 5: 'Pausing', 6: 'Paused', 7: 'Stopping', 12: 'Resuming' }[printCode] || states[machineCode] || 'Printing') : 'Waiting for a print');
  show('filename', hasActiveJob ? info.Filename : 'Waiting for a print…'); show('progress', percent === null ? '—' : `${percent}%`); $('progressFill').style.width = `${percent || 0}%`;
  const remaining = info.RemainingSeconds == null ? total - current : Number(info.RemainingSeconds);
  show('layer', hasActiveJob ? `Layer ${info.CurrentLayer ?? '—'} / ${info.TotalLayer ?? '—'}` : 'Ready when you are'); show('remaining', hasActiveJob ? `Finishes ${finishTime(remaining)} · ${duration(remaining)} left` : 'No print queued');
  show('nozzle', degrees(s.TempOfNozzle));
  show('bed', degrees(s.TempOfHotbed)); show('chamber', degrees(s.TempOfBox));
  if (s.LightStatus && 'SecondLight' in s.LightStatus) updateLightState(Number(s.LightStatus.SecondLight) === 1 || s.LightStatus.SecondLight === true);
}
// CC1 announces its MainboardID in the topic of the frames it pushes on connect, so the
// dashboard can read it from the printer rather than make the user go and find it.
// Long enough for the discovery service's retries (~6.4 s) on a slow printer.
const SERIAL_DISCOVERY_TIMEOUT = 12000;
function mainboardIdFrom(raw) {
  const topic = typeof raw?.Topic === 'string' ? raw.Topic.replace(/^sdcp\/[a-z]+\//i, '') : '';
  return [raw?.Data?.MainboardID, raw?.Data?.Data?.MainboardID, raw?.MainboardID, topic]
    .find(candidate => typeof candidate === 'string' && /^[0-9a-f]{8,64}$/i.test(candidate));
}
function discoverViaServer(ip, receive) {
  if (typeof fetch !== 'function' || location.protocol === 'file:') return;
  const started = Date.now();
  logConnection('info', `Asking the discovery service for the ID of ${ip}…`);
  fetch(`/api/discover?ip=${encodeURIComponent(ip)}`, { cache: 'no-store' })
    .then(async response => {
      const data = await response.json().catch(() => null);
      if (!response.ok) logConnection('warn', `Discovery service: ${data?.error || `HTTP ${response.status}`} (after ${Date.now() - started} ms).`);
      return response.ok ? data : null;
    })
    .then(data => {
      const serial = mainboardIdFrom({ MainboardID: data?.serialNumber });
      if (serial) { logConnection('info', `Discovery service found ${serial} in ${Date.now() - started} ms.`); receive(serial); }
    }).catch(error => logConnection('warn', 'Discovery service unreachable.', error?.message || ''));
}
function discoveryNotice() {
  return 'No printer ID arrived. ' + (location.protocol === 'file:'
    ? 'Opening dashboard.html directly supports WebSocket announcements only. Run the dashboard with Docker for UDP discovery, or enter the Serial Number manually.'
    : 'Check that the printer is reachable. Without the Docker discovery service, detection depends on WebSocket announcements. You can also enter the Serial Number manually.');
}
let serialProbe, serialProbeDebounce, serialProbeTimeout;
function cancelSerialProbe(pending = false) {
  clearTimeout(serialProbeDebounce); clearTimeout(serialProbeTimeout);
  serialProbeDebounce = serialProbeTimeout = undefined;
  if (serialProbe) { serialProbe.onopen = serialProbe.onmessage = serialProbe.onerror = serialProbe.onclose = null; serialProbe.close(); serialProbe = undefined; }
  if (pending) setDiscoveryPending(false);
}
// Ask the printer for its ID while the form is still open, so the field fills itself in.
function probeSerial(ip) {
  cancelSerialProbe();
  if ($('printerModel').value === 'cc2' || !looksLikeAddress(ip)) return setDiscoveryPending(false);
  // Don't compete for the printer's connection slots with a session that is already live.
  if (saved.printerModel === 'cc1' && socket?.readyState === WebSocket.OPEN && saved.printerIp === ip && saved.serialNumber) {
    if (!$('serialNumber').value.trim()) $('serialNumber').value = saved.serialNumber;
    return setDiscoveryPending(false);
  }
  setDiscoveryPending(true);
  let probe;
  try { probe = new WebSocket(`ws://${ip}:3030/websocket`); } catch { return setDiscoveryPending(false); }
  serialProbe = probe;
  logConnection('info', `Probing ${ip}:3030 for its ID…`);
  const finish = () => { if (serialProbe === probe) cancelSerialProbe(true); };
  const failed = event => {
    if (serialProbe !== probe) return;
    logConnection('warn', `No printer ID from ${ip} (${event?.type === 'error' ? 'connection error' : event?.type === 'close' ? 'connection closed' : 'timed out'}).`);
    finish();
    $('settingsNotice').hidden = false;
    $('settingsNotice').textContent = discoveryNotice();
  };
  serialProbeTimeout = setTimeout(failed, SERIAL_DISCOVERY_TIMEOUT);
  probe.onopen = () => { if (serialProbe === probe) logConnection('info', `Probe connected to ${ip}:3030; waiting for the printer to announce its ID.`); };
  const receive = serialNumber => {
    if (serialProbe !== probe) return;
    $('serialNumber').value = serialNumber; $('settingsNotice').hidden = true;
    finish();
  };
  discoverViaServer(ip, receive);
  probe.onmessage = event => {
    if (event.data === 'pong') return;
    let data; try { data = JSON.parse(event.data); } catch { return; }
    const serialNumber = mainboardIdFrom(data);
    if (!serialNumber) return;
    receive(serialNumber);
  };
  probe.onerror = failed; probe.onclose = failed;
}
function scheduleSerialProbe() {
  clearTimeout(serialProbeDebounce); serialProbeDebounce = undefined;
  cancelSerialProbe(true);
  const ip = $('printerIp').value.trim();
  serialProbeDebounce = setTimeout(() => probeSerial(ip), SERIAL_PROBE_DELAY);
}
const SERIAL_PROBE_DELAY = 700;
function looksLikeAddress(value) {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(value) || /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(value);
}
let settingsPendingClose = false;
function setDiscoveryPending(pending) {
  $('serialSpinner').hidden = !pending;
  $('serialNumber').setAttribute('aria-busy', String(pending));
}
function startSession(active, cc2) {
  setConnection('Receiving live printer status.', true);
  logConnection('info', 'Session started; heartbeat every 15 seconds.');
  send(0, {}, active); send(1, {}, active); send(386, { Enable: 1 }, active);
  startCamera(saved.cameraUrl || `${saved.printerIp}:${cc2 ? '8080/?action=stream' : '3031/video'}`);
  lastMessageAt = Date.now(); lastPingAt = 0; missedPings = 0;
  heartbeatTimer = setInterval(() => {
    if (socket !== active || active.readyState !== WebSocket.OPEN) return;
    // Several unanswered heartbeats in a row means the printer is gone. Counting heartbeats rather than
    // elapsed time keeps throttled background tabs from tripping this.
    missedPings = lastPingAt && lastMessageAt < lastPingAt ? missedPings + 1 : 0;
    if (missedPings) logConnection('warn', `No reply to heartbeat (${missedPings}/${MAX_MISSED_HEARTBEATS} missed); the printer may just be slow.`);
    if (missedPings >= MAX_MISSED_HEARTBEATS) return active.onlost?.('Printer stopped responding.');
    sendHeartbeat(active);
  }, 15000);
}
function stopConnection(preserveReplay = false) {
  if (!preserveReplay && typeof window !== 'undefined') window.printReplay?.detach?.();
  resetPrintControls(false);
  clearTimeout(reconnectTimer); clearTimeout(discoveryTimer); clearTimeout(connectTimer); clearInterval(heartbeatTimer); heartbeatTimer = undefined;
  connectionVersion++; retrying = false;
  if (socket) logConnection('info', 'Connection stopped.');
  if (socket) { socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null; socket.close(); socket = undefined; }
}
function connect() {
  clearTimeout(reconnectTimer); clearTimeout(connectTimer); retrying = false;
  // A background reconnect must not cancel the lookup running in an open Settings form.
  if (!$('settingsDialog').open) cancelSerialProbe(true);
  const cc2 = saved.printerModel === 'cc2';
  // CC2 needs its serial number up front because it forms part of the MQTT topic it
  // publishes to. CC1 can start with none and ask the printer for it.
  const discovering = !cc2 && !saved.serialNumber;
  if (!saved.printerIp || (cc2 && (!saved.serialNumber || !saved.accessCode))) return openSettings();
  const version = ++connectionVersion;
  clearInterval(heartbeatTimer); heartbeatTimer = undefined;
  if (socket) { socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null; socket.close(); }
  let active;
  let connectionError = '';
  stopPrinterCamera(); $('camera').hidden = true; stopLocalCamera(); $('cameraEmpty').hidden = false;
  $('cameraOfflineMessage').textContent = 'Connect your printer to start the live camera feed.';
  updateStatus({ Status: { CurrentStatus: 0 } });
  updateLightState(false);
  logConnection('info', `Connecting to ${saved.printerIp}${cc2 ? ':9001 (MQTT)' : ':3030 (WebSocket)'}…`);
  try { active = socket = cc2 ? new CC2Connection(saved) : new WebSocket(`ws://${saved.printerIp}:3030/websocket`); } catch (error) {
    logConnection('error', 'Could not create connection.', error);
    return setConnection('Invalid connection settings or missing protocol library.');
  }
  setConnection('Connecting to printer…');
  // An unreachable address can leave a WebSocket "connecting" for minutes; CC2 has its own timeout.
  if (!cc2) connectTimer = setTimeout(() => {
    if (version === connectionVersion && active.readyState !== WebSocket.OPEN) active.onlost('Printer did not respond.');
  }, CONNECT_TIMEOUT);
  active.onopen = () => {
    if (version !== connectionVersion) return;
    clearTimeout(connectTimer);
    logConnection('info', discovering ? 'Connected; waiting for the printer to identify itself.' : 'Connected.');
    retryDelay = 1500; lastMessageAt = Date.now();
    if (discovering) {
      setDiscoveryPending(true);
      setConnection('Waiting for the printer to identify itself…');
      discoveryTimer = setTimeout(() => {
        if (version !== connectionVersion) return;
        setDiscoveryPending(false); settingsPendingClose = false;
        stopConnection();
        if (!$('settingsDialog').open) return openSettings(discoveryNotice());
        // Don't overwrite whatever is being typed into an open form.
        $('settingsNotice').hidden = false;
        $('settingsNotice').textContent = discoveryNotice();
      }, SERIAL_DISCOVERY_TIMEOUT);
      discoverViaServer(saved.printerIp, serialNumber => {
        if (version === connectionVersion && active.readyState === WebSocket.OPEN) {
          active.onmessage({ data: JSON.stringify({ MainboardID: serialNumber }) });
        }
      });
      return;
    }
    startSession(active, cc2);
  };
  active.onmessage = e => {
    if (version !== connectionVersion) return;
    // Report only the first message after each heartbeat, so this is one line per heartbeat.
    if (lastPingAt && lastMessageAt < lastPingAt) {
      let kind = 'message';
      if (e.data === 'pong') kind = 'pong';
      else try { const reply = JSON.parse(e.data); kind = reply.Status ? 'status' : reply.Data?.Cmd != null ? `reply to command ${reply.Data.Cmd}` : kind; } catch { }
      logConnection('info', `Heartbeat answered in ${Date.now() - lastPingAt} ms (${kind}).`);
    }
    lastMessageAt = Date.now();
    if (e.data === 'pong') return;
    try {
      const data = JSON.parse(e.data);
      if (discovering && !saved.serialNumber) {
        const serialNumber = mainboardIdFrom(data);
        if (serialNumber) {
          clearTimeout(discoveryTimer);
          logConnection('info', `Printer identified itself as ${serialNumber}.`);
          saved.serialNumber = serialNumber;
          saveActiveProfile();
          updatePrinterSwitch();
          // The open form may have been switched to the CC2 meanwhile; keep its fields untouched.
          if ($('printerModel').value !== 'cc2') {
            $('serialNumber').value = serialNumber;
            setDiscoveryPending(false);
            if (settingsPendingClose && $('settingsDialog').open) $('settingsDialog').close();
          } else if (settingsDrafts?.cc1) settingsDrafts.cc1.serialNumber = serialNumber;
          settingsPendingClose = false;
          startSession(active, cc2);
        }
      }
      handlePrintResponse(data); handleDeviceResponse(data); const video = data.Data?.Data?.VideoUrl || data.Data?.VideoUrl; if (video && !saved.cameraUrl) startCamera(video); updateStatus(data);
    } catch { }
  };
  active.onerror = event => { if (version === connectionVersion) {
    logConnection('warn', 'Connection error.', event?.message || ''); connectionError = cc2 ? event.message || 'CC2 connection failed.' : ''; setConnection(connectionError || 'Connection issue detected; attempting to recover…'); } };
  active.onlost = reason => {
    if (version !== connectionVersion) return;
    if (reason && !connectionError) connectionError = reason;
    // Release the printer's connection slot even if the socket never reported closing.
    active.onopen = active.onmessage = active.onerror = active.onclose = active.onlost = null;
    try { active.close(); } catch { }
    clearTimeout(discoveryTimer); clearTimeout(connectTimer);
    clearInterval(heartbeatTimer); heartbeatTimer = undefined; socket = undefined; retrying = true;
    // The last print report is now stale; stop repeating it to the replay service.
    if (typeof window !== 'undefined') window.printReplay?.suspend?.();
    const wait = retryDelay; retryDelay = Math.min(retryDelay * 2, 30000);
    logConnection('warn', `Connection lost: ${(connectionError || 'closed').replace(/\.$/, '')}. Retrying in ${Math.ceil(wait / 1000)} seconds.`);
    setConnection(`${connectionError || 'Connection lost.'} Retrying in ${Math.ceil(wait / 1000)} seconds…`);
    if (discovering && $('settingsDialog').open) { $('settingsNotice').hidden = false; $('settingsNotice').textContent = `Could not reach ${saved.printerIp}. Check the address and that the printer is powered on.`; }
    reconnectTimer = setTimeout(connect, wait);
  };
  active.onclose = event => {
    if (version !== connectionVersion) return;
    if (event?.code) logConnection('info', `Socket closed (code ${event.code}${event.reason ? `, ${event.reason}` : ''}${event.wasClean === false ? ', not clean' : ''}).`);
    active.onlost?.();
  };
}
// Retry straight away when the network returns or the tab comes back, instead of waiting out a
// backoff of up to 30 seconds.
function retryNow(event) {
  if (!retrying || bothView) return;
  logConnection('info', `Retrying now (${event?.type === 'online' ? 'network is back' : 'tab is visible again'}).`);
  retryDelay = 1500;
  connect();
}
const mobileFullscreenQuery = typeof matchMedia === 'function'
  ? matchMedia('(max-width: 720px), (max-width: 960px) and (max-height: 600px)') : null;
for (const setting of ['lockTemperaturesDuringPrint', 'lockFansDuringPrint']) {
  $(setting).checked = saved[setting] === true;
  $(setting).onchange = () => {
    saved[setting] = $(setting).checked;
    persistSettings(setting);
    updateDeviceControls();
  };
}
function updateModelSettings() {
  const cc2 = $('printerModel').value === 'cc2';
  $('cc2Settings').hidden = !cc2;
  $('accessCode').required = cc2;
  $('accessCode').disabled = !cc2;
  $('serialLabel').textContent = cc2 ? 'Printer serial number (SN)' : 'Serial Number';
  $('serialNumber').required = cc2;
  $('serialHint').hidden = cc2;
  syncCameraPicker();
  populateCameraDevices();
  $('cameraUrl').placeholder = cc2 ? 'http://192.168.1.50:8080/?action=stream' : 'http://192.168.1.50:3031/video';
  if (cc2) cancelSerialProbe(true);
  else if ($('settingsDialog').open && !$('serialNumber').value.trim()) scheduleSerialProbe();
}
// Other views (Both view panels, other tabs) share these toggles through storage.
addEventListener('storage', () => {
  const latest = readStoredSettings();
  for (const setting of ['lockTemperaturesDuringPrint', 'lockFansDuringPrint']) {
    saved[setting] = latest[setting] === true;
    $(setting).checked = saved[setting];
  }
  updateDeviceControls();
});
function openSettings(notice = '') {
  // In Both view each panel saves its own edits, so reload them before editing here.
  if (bothView) Object.assign(saved, readStoredSettings());
  settingsDrafts = JSON.parse(JSON.stringify(saved.profiles));
  editingModel = saved.printerModel;
  for (const key of connectionFields) $(key).value = saved[key] || '';
  $('printerModel').value = editingModel;
  updateModelSettings();
  $('settingsNotice').hidden = !notice; $('settingsNotice').textContent = notice;
  $('settingsDialog').showModal();
  if (!notice && editingModel === 'cc1' && !$('serialNumber').value.trim()) scheduleSerialProbe();
}
$('cameraSource').onchange = () => {
  $('cameraUrl').value = $('cameraSource').value === 'local' ? ($('cameraDevice').value || 'local:') : '';
  syncCameraPicker();
};
$('cameraDevice').onchange = () => { $('cameraUrl').value = $('cameraDevice').value; };
$('cameraDualToggle').onchange = () => { $('cameraDual').value = $('cameraDualToggle').checked ? '1' : ''; };
$('printerModel').onchange = () => {
  cancelSerialProbe(true);
  settingsDrafts[editingModel] = Object.fromEntries(connectionFields.map(key => [key, $(key).value]));
  editingModel = $('printerModel').value;
  for (const key of connectionFields) $(key).value = settingsDrafts[editingModel]?.[key] || '';
  $('settingsNotice').hidden = true;
  updateModelSettings();
};
$('switchBoth').onclick = showBothPrinters;
$('switchCC1').onclick = () => selectPrinter('cc1');
$('switchCC2').onclick = () => selectPrinter('cc2');
updatePrinterSwitch();
$('printerIp').addEventListener('input', scheduleSerialProbe);
$('settingsButton').onclick = () => openSettings();
$('lightToggle').onclick = () => { const next = !currentLightOn; updateLightState(next); send(403, { LightStatus: { SecondLight: next ? 1 : 0 } }); };
$('stopPrint').onclick = () => controlPrint(130, 'stopPrint', 'Stop');
$('resumePrint').onclick = () => controlPrint(131, 'resumePrint', 'Resume');
$('pausePrint').onclick = () => controlPrint(129, 'pausePrint', 'Pause');
$('fullscreenButton').onclick = async () => {
  try { document.fullscreenElement ? await document.exitFullscreen() : await document.querySelector('.shell').requestFullscreen(); }
  catch { show('printControlStatus', 'Fullscreen is not available in this browser.'); }
};
let fullscreenOrientationRequested = false;
async function updateFullscreenOrientation(fullscreen) {
  const orientation = globalThis.screen?.orientation;
  if (!fullscreen) {
    if (fullscreenOrientationRequested) {
      fullscreenOrientationRequested = false;
      try { orientation?.unlock?.(); } catch { /* Browser may already have released the lock. */ }
    }
    return;
  }
  if (!mobileFullscreenQuery?.matches || !orientation?.lock) return;
  fullscreenOrientationRequested = true;
  try {
    await orientation.lock('landscape');
    if (document.fullscreenElement !== document.querySelector('.shell')) {
      orientation.unlock?.();
      fullscreenOrientationRequested = false;
    }
  } catch { /* Keep fullscreen usable when orientation locking is unsupported or denied. */ }
}
document.addEventListener('fullscreenchange', () => {
  const fullscreen = document.fullscreenElement === document.querySelector('.shell');
  updateFullscreenOrientation(fullscreen);
  $('fullscreenButton').textContent = fullscreen ? '⛶' : '⛶';
  if (fullscreen && !bothView) $('printerSwitch').before($('lightToggle'));
  else $('camera').after($('lightToggle'));
  // Print controls sit on the camera, except in fullscreen where they join the job panel.
  if (fullscreen) $('printControlStatus').before($('printControls'));
  else $('liveBadge').before($('printControls'));
});
// Dismissing the form also cancels the pending auto-close, so a later detection cannot shut a reopened one.
$('settingsDialog').addEventListener('close', () => { settingsPendingClose = false; cancelSerialProbe(true); });
$('serialNumber').addEventListener('input', () => cancelSerialProbe(true));
$('closeButton').onclick = () => $('settingsDialog').close();
// Chrome's own validation bubble is easy to miss inside a modal dialog, and a blocked
// submit otherwise looks like the Save button doing nothing.
const settingsRequirements = {
  printerIp: 'Enter the printer IP address.',
  serialNumber: 'Enter the printer serial number, or use the Centauri Carbon (CC1) and let the dashboard detect it.',
  accessCode: 'Enter the CC2 LAN access code from the printer touchscreen.'
};
$('settingsForm').addEventListener('invalid', event => {
  const requirement = settingsRequirements[event.target.id];
  if (requirement) { $('settingsNotice').hidden = false; $('settingsNotice').textContent = requirement; }
}, true);
$('settingsForm').onsubmit = e => {
  e.preventDefault();
  // Panels hold the old settings; close them before saving and reopen them afterwards.
  const restoreBothView = bothView;
  closeBothView();
  saved.printerModel = embedded ? embeddedModel : $('printerModel').value; saved.accessCode = $('accessCode').value.trim(); saved.printerIp = $('printerIp').value.trim(); saved.serialNumber = $('serialNumber').value.trim(); saved.cameraUrl = $('cameraUrl').value.trim();
  saved.cameraDual = isLocalCamera(saved.cameraUrl) && $('cameraDual').value === '1' ? '1' : '';
  saveActiveProfile();
  updatePrinterSwitch();
  $('settingsNotice').hidden = true;
  // Leave the dialog up while the printer is asked for its ID, so the spinner has somewhere to live.
  const detecting = saved.printerModel !== 'cc2' && !saved.serialNumber;
  settingsPendingClose = detecting; setDiscoveryPending(detecting);
  if (!detecting) $('settingsDialog').close();
  cancelSerialProbe();
  stopConnection();
  if (restoreBothView && !detecting) showBothPrinters();
  if (!bothView) connect();
};
$('camera').onerror = () => {
  if (cameraPaused) return;
  $('camera').hidden = true;
  // Only retry while the printer itself is reachable; a reconnect restarts the camera anyway.
  const retry = Boolean(printerCameraUrl) && socket?.readyState === WebSocket.OPEN;
  const wait = cameraRetryDelay;
  if (retry) {
    clearTimeout(cameraRetryTimer);
    cameraRetryTimer = setTimeout(() => reloadPrinterCamera('retry after error'), wait);
    cameraRetryDelay = Math.min(cameraRetryDelay * 2, 30000);
  }
  if (printerCameraUrl) logConnection('warn', `Camera stream failed${retry ? `; retrying in ${Math.ceil(wait / 1000)} seconds` : ''}.`, printerCameraUrl);
  // In dual view the local camera may still be live; keep it up.
  placePip();
  if ($('cameraLocal')?.hidden === false) return;
  $('cameraEmpty').hidden = false;
  $('cameraOfflineMessage').textContent = retry
    ? `Camera stream dropped. Reconnecting in ${Math.ceil(wait / 1000)} seconds…`
    : 'Camera stream unavailable. Check the camera URL or that the printer camera is enabled.';
};
$('camera').onload = () => {
  if (cameraRetryDelay > 2000) logConnection('info', 'Camera stream restored.');
  cameraRetryDelay = 2000;
  $('camera').hidden = false;
  $('cameraEmpty').hidden = true;
};
addEventListener('online', event => {
  retryNow(event);
  if (cameraRetryTimer) reloadPrinterCamera('network is back');
});
addEventListener('offline', () => logConnection('warn', 'Browser reports the network is offline.'));
document.addEventListener('visibilitychange', event => {
  clearTimeout(cameraPauseTimer);
  if (document.visibilityState !== 'visible') {
    cameraPauseTimer = setTimeout(pausePrinterCamera, CAMERA_PAUSE_DELAY);
    return;
  }
  if (cameraPaused || cameraRetryTimer) { cameraPaused = false; reloadPrinterCamera('tab is visible again'); }
  if (retrying) return retryNow(event);
  // Probe a quiet link now so a dead one is noticed within a heartbeat or two.
  if (socket?.readyState === WebSocket.OPEN && Date.now() - lastMessageAt > 20000) {
    logConnection('info', `Tab visible; nothing heard for ${Math.round((Date.now() - lastMessageAt) / 1000)} seconds, checking the link.`);
    sendHeartbeat(socket);
  }
});
let bothViewBeforeHide = false;
addEventListener('pagehide', () => { bothViewBeforeHide = bothView; stopConnection(true); closeBothView(true); });
// Pages restored from the back/forward cache do not rerun scripts, so reconnect here.
addEventListener('pageshow', event => {
  if (!event.persisted) return;
  if (bothViewBeforeHide) showBothPrinters();
  if (!bothView) connect();
});
if (embedded) {
  document.body.classList.add('embedded-dashboard');
  document.querySelector('h1').textContent = embeddedModel === 'cc1' ? 'Centauri Carbon · CC1' : 'Centauri Carbon 2 · CC2';
  $('printerModel').disabled = true;
  // Match each panel to its contents, including wrapped status messages.
  if (typeof ResizeObserver !== 'undefined' && window.frameElement) {
    new ResizeObserver(() => {
      window.frameElement.style.height = `${document.querySelector('.shell').scrollHeight}px`;
    }).observe(document.querySelector('.shell'));
  }
}
if (!embedded && saved.viewMode === 'both' && profileReady('cc1') && profileReady('cc2')) showBothPrinters();
else connect();

