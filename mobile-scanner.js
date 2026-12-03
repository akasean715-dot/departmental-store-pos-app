import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js";
import { getFirestore, doc, getDoc, addDoc, updateDoc, collection, Timestamp, onSnapshot } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const sessionsCol = collection(db, "scanner_sessions");
const scansCol = collection(db, "mobile_scans");
const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const sessionId = params.get("session");
let scanner = null, cameraRunning = false, lastCode = "", lastAt = 0, sessionUnsubscribe = null;

function setStatus(message, connected = false) {
  $("mobileSessionStatus").textContent = message;
  $("mobileConnectionDot").className = connected ? "online" : "offline";
  $("mobileConnectionText").textContent = connected ? "Paired with PC" : "Not connected";
}
function toast(message) {
  $("mobileToast").textContent = message;
  $("mobileToast").className = "toast show";
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => $("mobileToast").className = "toast", 2500);
}
async function validateSession() {
  if (!sessionId || !/^[a-f0-9]{32}$/i.test(sessionId)) {
    setStatus("Invalid pairing link. Scan the QR code displayed on your PC.");
    $("mobileStartButton").disabled = true;
    return;
  }
  try {
    const sessionRef = doc(sessionsCol, sessionId);
    const snap = await getDoc(sessionRef);
    if (!snap.exists() || !snap.data().active || (snap.data().expiresAt?.toDate?.() || new Date(0)) < new Date()) {
      setStatus("This pairing code has expired or was disconnected. Generate a new QR code on the PC.");
      return;
    }
    await updateDoc(sessionRef, { connected: true, connectedAt: Timestamp.now() });
    setStatus("Connected to PC checkout. Ready to scan.", true);
    $("mobileStartButton").disabled = false;
    sessionUnsubscribe = onSnapshot(sessionRef, fresh => {
      const data = fresh.data();
      if (!fresh.exists() || !data?.active || (data.expiresAt?.toDate?.() || new Date(0)) < new Date()) {
        stopCamera();
        setStatus("PC disconnected this scanner. Scan a new pairing QR code.");
        $("mobileStartButton").disabled = true;
      } else setStatus("Connected to PC checkout. Ready to scan.", true);
    });
  } catch (error) {
    console.error(error);
    setStatus("Could not verify pairing. Check internet connection and Firestore rules.");
  }
}
async function sendBarcode(rawCode) {
  const barcode = String(rawCode || "").trim();
  if (!barcode) return;
  const now = Date.now();
  if (barcode === lastCode && now - lastAt < 1400) return;
  if (now - lastAt < 450) return;
  lastCode = barcode; lastAt = now;
  $("mobileLastScan").textContent = barcode;
  $("mobileScanFeedback").textContent = "Sending barcode to PC…";
  try {
    await addDoc(scansCol, { sessionId, barcode, status: "pending", createdAt: Timestamp.now() });
    $("mobileScanFeedback").textContent = "Sent to PC checkout ✓";
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator(), gain = ctx.createGain();
      osc.connect(gain); gain.connect(ctx.destination); osc.frequency.value = 1050; gain.gain.value = 0.35;
      osc.start(); osc.stop(ctx.currentTime + 0.12); osc.onended = () => ctx.close();
    } catch {}
  } catch (error) {
    console.error(error);
    $("mobileScanFeedback").textContent = "Could not send. Check your connection.";
    toast("Barcode could not be sent to the PC.");
  }
}
async function startCamera() {
  try {
    if (!window.Html5Qrcode) throw new Error("Camera scanner library did not load. Refresh this page.");
    scanner = scanner || new Html5Qrcode("mobileReader");
    const cameras = await Html5Qrcode.getCameras();
    if (!cameras.length) throw new Error("No camera was found on this phone.");
    const rear = cameras.find(c => /back|rear|environment/i.test(c.label));
    await scanner.start(rear?.id || cameras[cameras.length - 1].id,
      { fps: 12, qrbox: { width: 280, height: 140 }, aspectRatio: 1.6 },
      decoded => sendBarcode(decoded), () => {});
    cameraRunning = true;
    $("mobileStartButton").disabled = true;
    $("mobileStopButton").disabled = false;
    $("mobileScanFeedback").textContent = "Camera active. Point it at a product barcode.";
  } catch (error) {
    console.error(error);
    toast(error.message || "Could not start camera. Allow camera access and use HTTPS.");
  }
}
async function stopCamera() {
  if (scanner && cameraRunning) { try { await scanner.stop(); } catch {} }
  cameraRunning = false;
  $("mobileStartButton").disabled = false;
  $("mobileStopButton").disabled = true;
  $("mobileScanFeedback").textContent = "Camera stopped.";
}
$("mobileStartButton").addEventListener("click", startCamera);
$("mobileStopButton").addEventListener("click", stopCamera);
window.addEventListener("pagehide", () => { if (cameraRunning) scanner?.stop().catch(() => {}); sessionUnsubscribe?.(); });
window.addEventListener("online", () => { if (sessionId) setStatus("Internet restored. Recheck the pairing if scans do not send.", true); });
validateSession();
