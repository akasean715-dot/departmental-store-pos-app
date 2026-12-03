import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js";
import { getFirestore, doc, getDoc, addDoc, updateDoc, collection, Timestamp, onSnapshot } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const sessionsCol = collection(db, "scanner_sessions");
const scansCol = collection(db, "mobile_scans");
const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const sessionId = params.get("session") || localStorage.getItem("savroScannerSessionId");
if (params.get("session")) localStorage.setItem("savroScannerSessionId", params.get("session"));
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
      localStorage.removeItem("savroScannerSessionId");
      setStatus("This pairing code has expired or was disconnected. Generate a new QR code on the PC.");
      return;
    }
    await updateDoc(sessionRef, { connected: true, connectedAt: Timestamp.now() });
    const pcFresh = snap.data().pcLastSeenAt?.toDate && (Date.now() - snap.data().pcLastSeenAt.toDate().getTime() < 65000);
    setStatus(pcFresh ? "Connected to PC checkout. Ready to scan." : "Paired · PC is offline. Scans will wait for reconnection.", pcFresh);
    $("mobileStartButton").disabled = false;
    sessionUnsubscribe = onSnapshot(sessionRef, fresh => {
      const data = fresh.data();
      if (!fresh.exists() || !data?.active || (data.expiresAt?.toDate?.() || new Date(0)) < new Date()) {
        stopCamera();
        setStatus("PC disconnected this scanner. Scan a new pairing QR code.");
        $("mobileStartButton").disabled = true;
       } else {
        const fresh = data?.pcLastSeenAt?.toDate && (Date.now() - data.pcLastSeenAt.toDate().getTime() < 65000);
        setStatus(fresh ? "Connected to PC checkout. Ready to scan." : "Paired · PC is offline. Scans will sync when it reconnects.", !!fresh);
      }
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
    await addDoc(scansCol, { sessionId, barcode, source: "mobile-camera", status: "pending", createdAt: Timestamp.now() });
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
function isValidRetailCameraRead(decoded, decodedResult) {
  const code = String(decoded || "").trim();
  if (!code) return false;
  const formatName = decodedResult?.result?.format?.formatName || "";
  const digits = code.replace(/\\s+/g, "");
  const checkDigitValid = (length, weights) => {
    if (!new RegExp(`^\\\\d{${length}}$`).test(digits)) return false;
    const body = digits.slice(0, -1).split("").map(Number);
    const sum = body.reduce((total, digit, index) => total + digit * weights[index % weights.length], 0);
    return (10 - (sum % 10)) % 10 === Number(digits.slice(-1));
  };
  if (formatName === "EAN_13") return checkDigitValid(13, [1, 3]);
  if (formatName === "EAN_8") return checkDigitValid(8, [3, 1]);
  if (formatName === "UPC_A") return checkDigitValid(12, [3, 1]);
  return true;
}

async function startCamera() {
  try {
    if (!window.Html5Qrcode) throw new Error("Camera scanner library did not load. Refresh this page.");
    const retailFormats = [
      Html5QrcodeSupportedFormats.EAN_13,
      Html5QrcodeSupportedFormats.EAN_8,
      Html5QrcodeSupportedFormats.UPC_A,
      Html5QrcodeSupportedFormats.UPC_E,
      Html5QrcodeSupportedFormats.CODE_128,
      Html5QrcodeSupportedFormats.CODE_39,
      Html5QrcodeSupportedFormats.ITF
    ];
    scanner = scanner || new Html5Qrcode("mobileReader", { formatsToSupport: retailFormats, verbose: false });
    const cameras = await Html5Qrcode.getCameras();
    if (!cameras.length) throw new Error("No camera was found on this phone.");
    const rear = cameras.find(c => /back|rear|environment/i.test(c.label));
    await scanner.start(rear?.id || cameras[cameras.length - 1].id,
      { fps: 12, qrbox: { width: 280, height: 140 }, aspectRatio: 1.6 },
      (decoded, decodedResult) => {
        if (!isValidRetailCameraRead(decoded, decodedResult)) {
          $("mobileScanFeedback").textContent = "Barcode read unclear. Hold steady and align one barcode inside the frame.";
          return;
        }
        sendBarcode(decoded);
      }, () => {});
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
window.addEventListener("online", () => { if (sessionId) validateSession(); });
window.addEventListener("beforeinstallprompt", event => { event.preventDefault(); window.deferredInstallPrompt = event; const button = document.getElementById("installAppButton"); if (button) button.hidden = false; });
window.addEventListener("appinstalled", () => { const button = document.getElementById("installAppButton"); if (button) button.hidden = true; toast("SAVRO Scanner installed successfully."); });
if ("serviceWorker" in navigator) window.addEventListener("load", () => navigator.serviceWorker.register("./service-worker.js").catch(err => console.warn("Service worker registration failed:", err)));
const installButton = document.getElementById("installAppButton");
installButton?.addEventListener("click", async () => {
  if (window.deferredInstallPrompt) { window.deferredInstallPrompt.prompt(); await window.deferredInstallPrompt.userChoice; window.deferredInstallPrompt = null; installButton.hidden = true; }
  else toast("On iPhone use Share → Add to Home Screen. On Android use the browser menu → Install app.");
});
validateSession();
