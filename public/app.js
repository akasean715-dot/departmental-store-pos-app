import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-app.js";
import {
  getFirestore, doc, collection, getDoc, getDocs, setDoc, addDoc, updateDoc, deleteDoc,
  onSnapshot, query, where, orderBy, limit, Timestamp, runTransaction,
  enableIndexedDbPersistence
} from "https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);
const productsCol = collection(db, "products");
const salesCol = collection(db, "sales");
const mobileScansCol = collection(db, "mobile_scans");
const scannerSessionsCol = collection(db, "scanner_sessions");
const cartRef = doc(db, "active_cart", "current_counter");
const money = n => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format(Number(n || 0));
const $ = id => document.getElementById(id);
let cart = [], products = [], scanner = null, cameraRunning = false, lastScanAt = 0, scanCooldown = false;
let editingBarcode = null, currentReceipt = null, reportSales = [];
let activeMobileSessionId = null, mobileScanUnsubscribe = null, mobileSessionUnsubscribe = null;
const mobileProcessing = new Set();

try { await enableIndexedDbPersistence(db); }
catch (e) { console.warn("Offline persistence unavailable (often because another tab is open):", e.code || e); }

function toast(message, type = "") {
  const el = $("toast"); el.textContent = message; el.className = `toast show ${type}`;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => el.className = "toast", 2800);
}
function setConnection(ok, label) {
  $("connectionDot").className = ok ? "online" : "offline";
  $("connectionText").textContent = label;
}
function totals(items = cart) {
  const subtotal = items.reduce((s, i) => s + Number(i.price) * Number(i.qty), 0);
  const gstTotal = items.reduce((s, i) => s + Number(i.price) * Number(i.qty) * Number(i.gstPercent || 0) / 100, 0);
  return { subtotal, gstTotal, grandTotal: subtotal + gstTotal };
}
function renderCart() {
  const host = $("cartItems");
  $("cartItemCount").textContent = cart.reduce((sum, item) => sum + Number(item.qty || 0), 0);
  if (!cart.length) host.innerHTML = `<div class="empty-state"><div class="empty-icon">🛒</div><strong>Your cart is empty</strong><p>Scan or search for a product to begin.</p></div>`;
  else host.innerHTML = cart.map(item => `<div class="cart-item" data-barcode="${escapeAttr(item.barcode)}">
    <div class="cart-product"><strong>${escapeHtml(item.name)}</strong><small>${escapeHtml(item.barcode)} · ${money(item.price)} each · ${Number(item.gstPercent || 0)}% GST</small></div>
    <div class="qty-control"><button data-qty="-1" aria-label="Decrease quantity">−</button><strong>${item.qty}</strong><button data-qty="1" aria-label="Increase quantity">+</button></div>
    <div class="line-price">${money(item.price * item.qty)}</div><button class="remove-item" data-remove aria-label="Remove item">×</button></div>`).join("");
  const t = totals();
  $("subtotal").textContent = money(t.subtotal); $("gstTotal").textContent = money(t.gstTotal);
  $("grandTotal").textContent = money(t.grandTotal); $("checkoutAmount").textContent = money(t.grandTotal);
  $("checkoutButton").disabled = !cart.length;
}
function escapeHtml(s = "") { return String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c])); }
function escapeAttr(s = "") { return escapeHtml(s); }
function cartWrite(next) {
  return setDoc(cartRef, { items: next, updatedAt: Timestamp.now() });
}
onSnapshot(cartRef, snap => {
  cart = snap.exists() ? (snap.data().items || []) : [];
  renderCart(); setConnection(navigator.onLine, navigator.onLine ? "Connected · live sync" : "Offline");
}, err => { console.error(err); setConnection(false, "Sync unavailable"); toast("Cannot read the shared cart. Check Firestore rules.", "error"); });
window.addEventListener("online", () => setConnection(true, "Online · live sync"));
window.addEventListener("offline", () => setConnection(false, "Offline"));

async function addBarcode(code, options = {}) {
  const barcode = String(code || "").trim();
  if (!barcode) return;

  try {
    const productRef = doc(productsCol, barcode);
    const productSnap = await getDoc(productRef);

    if (!productSnap.exists()) {
      // Camera reads can occasionally be unclear. Ask before registering an unknown
      // camera result so a misread never silently becomes a new catalogue product.
      if (options.source && options.source.includes("camera")) {
        const proceed = confirm(
          `The camera read barcode "${barcode}", but it is not in your product catalogue.\\n\\nCheck that the digits match the printed barcode before adding this product. Continue?`
        );
        if (!proceed) return;
      }
      $("formBarcode").value = barcode;
      $("formName").value = "";
      $("formPrice").value = "";
      $("formGst").value = "0";
      $("formStock").value = "1";
      editingBarcode = null;
      $("productModalTitle").textContent = "Add scanned product";
      openModal("productModal");
      toast("Barcode not found. Add it as a new product.");
      return;
    }

    // Read the latest saved product and cart together. The saved catalogue price
    // is always used, including when this barcode is already in the cart.
    await runTransaction(db, async tx => {
      const [freshProduct, freshCart] = await Promise.all([
        tx.get(productRef),
        tx.get(cartRef)
      ]);

      if (!freshProduct.exists()) throw new Error("This product was removed. Add it to inventory first.");

      const p = freshProduct.data();
      const items = freshCart.exists() ? (freshCart.data().items || []) : [];
      const idx = items.findIndex(item => item.barcode === barcode);
      const currentQty = idx >= 0 ? Number(items[idx].qty || 0) : 0;
      const stock = Number(p.stock || 0);

      if (stock <= currentQty) {
        throw new Error(stock <= 0
          ? `${p.name} is out of stock.`
          : `Only ${stock} unit(s) of ${p.name} are available.`);
      }

      // Refresh name, selling price and GST from the saved product record
      // every time the same barcode is scanned.
      const cartItem = {
        barcode,
        name: p.name,
        price: Number(p.price),
        gstPercent: Number(p.gstPercent || 0),
        qty: currentQty + 1
      };

      if (idx >= 0) items[idx] = cartItem;
      else items.push(cartItem);

      tx.set(cartRef, { items, updatedAt: Timestamp.now() });
    });

    highlightScan();
    playBeep();
    toast("Product added using its saved selling price.", "success");
  } catch (e) {
    console.error(e);
    toast(e.message || "Could not add product. Check your connection and Firestore rules.", "error");
  }
}
// USB/Bluetooth barcode scanners usually behave like a keyboard and finish with Enter.
// Capture fast scanner bursts anywhere on the billing page without requiring a focused input.
let hardwareBarcodeBuffer = "", hardwareLastKeyAt = 0;
document.addEventListener("keydown", event => {
  if (event.key === "Enter") {
    const now = Date.now();
    const code = hardwareBarcodeBuffer;
    const fastBurst = code.length >= 4 && now - hardwareLastKeyAt < 120;
    hardwareBarcodeBuffer = "";
    if (fastBurst) {
      event.preventDefault();
      event.stopImmediatePropagation();
      const target = event.target;
      if (target && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) && target.value.endsWith(code)) {
        target.value = target.value.slice(0, -code.length);
      }
      addBarcode(code);
    }
    return;
  }
  if (event.key.length !== 1 || event.ctrlKey || event.altKey || event.metaKey) return;
  const now = Date.now();
  if (now - hardwareLastKeyAt > 100) hardwareBarcodeBuffer = "";
  hardwareBarcodeBuffer += event.key;
  hardwareLastKeyAt = now;
  if (hardwareBarcodeBuffer.length > 100) hardwareBarcodeBuffer = "";
}, true);

function highlightScan() {
  $("reader").classList.add("scan-success"); setTimeout(() => $("reader").classList.remove("scan-success"), 450);
}
function playBeep() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.type = "sine";
    osc.frequency.value = 880;
    // Louder confirmation tone; the device/browser volume still controls the maximum.
    gain.gain.setValueAtTime(0.32, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.22);
    osc.start(ctx.currentTime);
    osc.stop(ctx.currentTime + 0.23);
    osc.onended = () => ctx.close();
  } catch (error) {
    console.warn("Scan confirmation sound could not play:", error);
  }
}
function watchMobileScannerSession(sessionId) {
  if (mobileScanUnsubscribe) mobileScanUnsubscribe();
  if (mobileSessionUnsubscribe) mobileSessionUnsubscribe();
  mobileScanUnsubscribe = null; mobileSessionUnsubscribe = null;
  activeMobileSessionId = sessionId;
  localStorage.setItem("savroScannerSessionId", sessionId);
  const sessionRef = doc(scannerSessionsCol, sessionId);
  mobileSessionUnsubscribe = onSnapshot(sessionRef, sessionSnap => {
    const data = sessionSnap.data();
    if (data?.active && data.connected) $("mobilePairStatus").textContent = "Phone paired · " + (data.pcOnline === false ? "PC offline — scans will sync when it reconnects" : "Ready to scan products");
    else if (data?.active) $("mobilePairStatus").textContent = "Waiting for your phone to connect · Pairing is saved on this device";
    else $("mobilePairStatus").textContent = "This phone has been disconnected. Pair it again to continue.";
  });
  mobileScanUnsubscribe = onSnapshot(query(mobileScansCol, where("sessionId", "==", sessionId)), snapshot => {
    snapshot.docChanges().forEach(change => {
      const scanDoc = change.doc;
      const scan = scanDoc.data();
      if (scan.status !== "pending" || mobileProcessing.has(scanDoc.id)) return;
      mobileProcessing.add(scanDoc.id);
      (async () => {
        try {
          await updateDoc(scanDoc.ref, { status: "processing", receivedAt: Timestamp.now() });
          $("mobilePairStatus").textContent = `Phone connected · Last barcode received: ${scan.barcode}`;
          await addBarcode(scan.barcode, { source: scan.source || "mobile-camera" });
          await updateDoc(scanDoc.ref, { status: "processed", processedAt: Timestamp.now() });
        } catch (error) {
          console.error("Mobile scan could not be processed:", error);
          try { await updateDoc(scanDoc.ref, { status: "error", error: error.message || "Processing failed" }); } catch {}
        } finally { mobileProcessing.delete(scanDoc.id); }
      })();
    });
  }, error => {
    console.error("Mobile scanner listener failed:", error);
    $("mobilePairStatus").textContent = "Connection error. Check Firestore rules and internet access.";
  });
}

async function connectMobileScanner() {
  try {
    if (!window.QRCode) throw new Error("QR code generator did not load. Check your internet connection.");
    let sessionId = localStorage.getItem("savroScannerSessionId");
    let existing = null;
    if (sessionId) {
      try { existing = await getDoc(doc(scannerSessionsCol, sessionId)); } catch {}
    }
    if (!existing?.exists() || !existing.data()?.active || (existing.data()?.expiresAt?.toDate?.() || new Date(0)) < new Date()) {
      sessionId = crypto.randomUUID().replace(/-/g, "");
      const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
      await setDoc(doc(scannerSessionsCol, sessionId), {
        active: true, connected: false, pcOnline: true,
        createdAt: Timestamp.now(), pcLastSeenAt: Timestamp.now(),
        expiresAt: Timestamp.fromDate(expiresAt)
      });
      localStorage.setItem("savroScannerSessionId", sessionId);
    } else {
      await updateDoc(doc(scannerSessionsCol, sessionId), { active: true, pcOnline: true, pcLastSeenAt: Timestamp.now() });
    }
    watchMobileScannerSession(sessionId);
    const scannerUrl = new URL("mobile-scanner.html", window.location.href);
    scannerUrl.searchParams.set("session", sessionId);
    $("mobilePairQr").innerHTML = "";
    new QRCode($("mobilePairQr"), { text: scannerUrl.href, width: 220, height: 220, correctLevel: QRCode.CorrectLevel.M });
    $("mobilePairUrl").textContent = scannerUrl.href;
    $("mobilePairStatus").textContent = existing?.exists() ? "Saved phone pairing restored. Scan this QR only to pair another phone." : "Scan once with your phone, then install SAVRO Scanner.";
    openModal("mobilePairModal");
  } catch (error) {
    console.error(error);
    toast(error.message || "Could not connect mobile scanner.", "error");
  }
}

async function restoreMobileScanner() {
  const sessionId = localStorage.getItem("savroScannerSessionId");
  if (!sessionId) return;
  try {
    const snap = await getDoc(doc(scannerSessionsCol, sessionId));
    if (!snap.exists() || !snap.data()?.active || (snap.data()?.expiresAt?.toDate?.() || new Date(0)) < new Date()) {
      localStorage.removeItem("savroScannerSessionId");
      return;
    }
    await updateDoc(doc(scannerSessionsCol, sessionId), { pcOnline: true, pcLastSeenAt: Timestamp.now() });
    watchMobileScannerSession(sessionId);
  } catch (error) { console.warn("Saved mobile scanner pairing could not be restored:", error); }
}

// A lightweight heartbeat lets the phone show when this checkout page is not open.
const pcHeartbeat = setInterval(() => {
  if (activeMobileSessionId && navigator.onLine) updateDoc(doc(scannerSessionsCol, activeMobileSessionId), { pcOnline: true, pcLastSeenAt: Timestamp.now() }).catch(() => {});
}, 20000);
window.addEventListener("pagehide", () => {
  if (activeMobileSessionId) updateDoc(doc(scannerSessionsCol, activeMobileSessionId), { pcOnline: false, pcLastSeenAt: Timestamp.now() }).catch(() => {});
  clearInterval(pcHeartbeat);
});

async function disconnectMobileScanner() {
  if (mobileScanUnsubscribe) mobileScanUnsubscribe();
  if (mobileSessionUnsubscribe) mobileSessionUnsubscribe();
  mobileScanUnsubscribe = null; mobileSessionUnsubscribe = null;
  if (activeMobileSessionId) {
    try { await updateDoc(doc(scannerSessionsCol, activeMobileSessionId), { active: false, endedAt: Timestamp.now() }); } catch (error) { console.warn(error); }
  }
  activeMobileSessionId = null;
  localStorage.removeItem("savroScannerSessionId");
  $("mobilePairStatus").textContent = "Mobile scanner disconnected.";
  toast("Mobile scanner disconnected.");
}
$("connectMobileButton").addEventListener("click", connectMobileScanner);
$("disconnectMobileButton").addEventListener("click", disconnectMobileScanner);
$("copyMobileLink").addEventListener("click", async () => {
  const link = $("mobilePairUrl").textContent;
  try { await navigator.clipboard.writeText(link); toast("Mobile scanner link copied.", "success"); }
  catch { toast("Could not copy link. Scan the QR code instead.", "error"); }
});

function isValidRetailCameraRead(decoded, decodedResult) {
  const code = String(decoded || "").trim();
  if (!code) return false;

  // html5-qrcode reports the decoded symbology. The scanner is configured below
  // for retail linear formats only (no QR codes / arbitrary 2D text).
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
  return true; // Code 128 / Code 39 / ITF do not use a universal check digit.
}

async function startCamera() {
  if (!window.Html5Qrcode) { toast("Scanner library did not load. Check your internet connection.", "error"); return; }
  try {
    const retailFormats = [
      Html5QrcodeSupportedFormats.EAN_13,
      Html5QrcodeSupportedFormats.EAN_8,
      Html5QrcodeSupportedFormats.UPC_A,
      Html5QrcodeSupportedFormats.UPC_E,
      Html5QrcodeSupportedFormats.CODE_128,
      Html5QrcodeSupportedFormats.CODE_39,
      Html5QrcodeSupportedFormats.ITF
    ];
    scanner = scanner || new Html5Qrcode("reader", { formatsToSupport: retailFormats, verbose: false });
    const cameras = await Html5Qrcode.getCameras();
    if (!cameras.length) throw new Error("No camera found.");
    const rear = cameras.find(c => /back|rear|environment/i.test(c.label));
    const cameraId = rear?.id || cameras[cameras.length - 1].id;
    await scanner.start(cameraId, { fps: 10, qrbox: { width: 250, height: 150 }, aspectRatio: 1.5 },
      (decoded, decodedResult) => {
        const now = Date.now();
        if (scanCooldown || now - lastScanAt < 1500) return;
        if (!isValidRetailCameraRead(decoded, decodedResult)) {
          $("scannerStatus").textContent = "Barcode read was unclear. Hold steady and align one barcode inside the frame.";
          return;
        }
        scanCooldown = true; lastScanAt = now; addBarcode(decoded, { source: "pc-camera" });
        setTimeout(() => { scanCooldown = false; }, 1500);
      }, () => {});
    cameraRunning = true; $("cameraToggle").textContent = "Stop Camera"; $("scannerStatus").textContent = "Camera active. Point it at a barcode or QR code.";
  } catch (e) { console.error(e); toast(e.message || "Unable to start camera. Allow camera access and use HTTPS.", "error"); }
}
async function stopCamera() {
  if (scanner && cameraRunning) { try { await scanner.stop(); } catch {} }
  cameraRunning = false; $("cameraToggle").textContent = "Start Camera"; $("scannerStatus").textContent = "Camera is stopped.";
}
$("cameraToggle").addEventListener("click", () => cameraRunning ? stopCamera() : startCamera());
window.addEventListener("pagehide", () => { if (cameraRunning) scanner?.stop().catch(() => {}); });

async function searchProducts() {
  const term = $("productSearch").value.trim().toLowerCase();
  if (!term) { $("searchResults").innerHTML = ""; return; }
  try {
    const snap = await getDocs(productsCol);
    const matches = snap.docs.map(d => ({ barcode: d.id, ...d.data() })).filter(p => p.name.toLowerCase().includes(term) || p.barcode.toLowerCase().includes(term)).slice(0, 12);
    $("searchResults").innerHTML = matches.length ? matches.map(p => `<button class="result-row" data-add="${escapeAttr(p.barcode)}"><span><strong>${escapeHtml(p.name)}</strong><small>${escapeHtml(p.barcode)} · Stock ${p.stock}</small></span><b>${money(p.price)}</b></button>`).join("") : `<p class="hint">No matching product found.</p>`;
  } catch (e) { toast("Product search failed.", "error"); }
}
$("searchButton").addEventListener("click", searchProducts);
$("productSearch").addEventListener("keydown", e => { if (e.key === "Enter") searchProducts(); });
$("searchResults").addEventListener("click", e => { const b = e.target.closest("[data-add]"); if (b) addBarcode(b.dataset.add); });
$("cartItems").addEventListener("click", async e => {
  const row = e.target.closest("[data-barcode]"); if (!row) return;
  const code = row.dataset.barcode;
  const next = cart.map(i => ({ ...i }));
  const idx = next.findIndex(i => i.barcode === code); if (idx < 0) return;
  if (e.target.closest("[data-remove]")) next.splice(idx, 1);
  else if (e.target.closest("[data-qty]")) {
    next[idx].qty += Number(e.target.closest("[data-qty]").dataset.qty);
    if (next[idx].qty <= 0) next.splice(idx, 1);
  } else return;
  try { await cartWrite(next); } catch (err) { toast("Could not update cart.", "error"); }
});
$("clearCart").addEventListener("click", async () => { if (!cart.length || !confirm("Clear the current shared cart?")) return; await cartWrite([]); });
$("checkoutButton").addEventListener("click", () => { $("paymentGrandTotal").textContent = money(totals().grandTotal); openModal("paymentModal"); });
document.querySelectorAll("[data-payment]").forEach(b => b.addEventListener("click", () => completeSale(b.dataset.payment)));

async function completeSale(paymentMode) {
  if (!cart.length) return;
  const saleId = crypto.randomUUID();
  try {
    let savedSale;
    await runTransaction(db, async tx => {
      const freshCart = await tx.get(cartRef);
      const items = freshCart.exists() ? (freshCart.data().items || []) : [];
      if (!items.length) throw new Error("The cart is empty.");
      const productSnaps = [];
      for (const item of items) productSnaps.push([item, await tx.get(doc(productsCol, item.barcode))]);
      for (const [item, pSnap] of productSnaps) {
        if (!pSnap.exists()) throw new Error(`Product ${item.name} no longer exists.`);
        const stock = Number(pSnap.data().stock || 0);
        if (stock < Number(item.qty)) throw new Error(`Not enough stock for ${item.name}. Available: ${stock}.`);
      }
      const t = totals(items);
      savedSale = { items, subtotal: t.subtotal, gstTotal: t.gstTotal, grandTotal: t.grandTotal, paymentMode, createdAt: Timestamp.now() };
      tx.set(doc(salesCol, saleId), savedSale);
      for (const [item, pSnap] of productSnaps) tx.update(doc(productsCol, item.barcode), { stock: Number(pSnap.data().stock) - Number(item.qty) });
      tx.set(cartRef, { items: [], updatedAt: Timestamp.now() });
    });
    closeModal("paymentModal"); currentReceipt = { id: saleId, ...savedSale };
    showReceipt(currentReceipt); toast("Sale saved and stock updated.", "success"); loadInventory(); loadReports();
  } catch (e) { console.error(e); toast(e.message || "Checkout failed. No stock was deducted.", "error"); }
}
function showReceipt(sale) {
  const date = sale.createdAt?.toDate ? sale.createdAt.toDate() : new Date();
  const t = { subtotal: sale.subtotal, gstTotal: sale.gstTotal, grandTotal: sale.grandTotal };
  $("receiptContent").innerHTML = `<div class="receipt-brand"><strong>DEPARTMENT STORE</strong><small>SALES RECEIPT</small></div><div class="receipt-meta"><span>Bill ID</span><b>${escapeHtml(sale.id)}</b><span>Date</span><b>${date.toLocaleString("en-IN")}</b><span>Payment</span><b>${escapeHtml(sale.paymentMode)}</b></div><div class="receipt-lines"><div class="receipt-line header"><span>Item</span><span>Qty</span><span>Amount</span></div>${sale.items.map(i => `<div class="receipt-line"><span>${escapeHtml(i.name)}<small>${Number(i.gstPercent || 0)}% GST</small></span><span>${i.qty}</span><span>${money(i.price * i.qty)}</span></div>`).join("")}</div><div class="receipt-totals"><div><span>Subtotal</span><b>${money(t.subtotal)}</b></div><div><span>GST</span><b>${money(t.gstTotal)}</b></div><div class="grand"><span>Grand total</span><b>${money(t.grandTotal)}</b></div></div><p class="receipt-thanks">Thank you for shopping with us!</p>`;
  openModal("receiptModal");
}
$("printReceipt").addEventListener("click", () => window.print());
document.querySelectorAll("[data-close]").forEach(b => b.addEventListener("click", () => closeModal(b.dataset.close)));
function openModal(id) { $(id).classList.add("open"); $(id).setAttribute("aria-hidden", "false"); }
function closeModal(id) { $(id).classList.remove("open"); $(id).setAttribute("aria-hidden", "true"); }
document.querySelectorAll(".modal").forEach(m => m.addEventListener("click", e => { if (e.target === m) closeModal(m.id); }));

$("productForm").addEventListener("submit", async e => {
  e.preventDefault();
  const barcode = $("formBarcode").value.trim();
  const product = { barcode, name: $("formName").value.trim(), price: Number($("formPrice").value), gstPercent: Number($("formGst").value), stock: Number($("formStock").value) };
  if (!barcode || !product.name || product.price < 0 || product.stock < 0) return toast("Please enter valid product details.", "error");
  try {
    if (editingBarcode && editingBarcode !== barcode) await deleteDoc(doc(productsCol, editingBarcode));
    await setDoc(doc(productsCol, barcode), product);
    closeModal("productModal"); $("productForm").reset(); editingBarcode = null; toast("Product saved.", "success"); loadInventory();
  } catch (err) { console.error(err); toast("Could not save product. Check Firestore rules.", "error"); }
});
$("addProductButton").addEventListener("click", () => {
  editingBarcode = null; $("productForm").reset(); $("formGst").value = "0"; $("productModalTitle").textContent = "Add product"; openModal("productModal");
});
async function loadInventory() {
  try {
    const snap = await getDocs(query(productsCol, orderBy("name")));
    products = snap.docs.map(d => ({ barcode: d.id, ...d.data() }));
    renderInventory();
  } catch (e) { console.error(e); $("inventoryRows").innerHTML = `<tr><td colspan="6">Unable to load inventory. Check Firestore rules.</td></tr>`; }
}
function renderInventory() {
  const term = $("inventorySearch").value.trim().toLowerCase();
  const list = products.filter(p => p.name.toLowerCase().includes(term) || p.barcode.toLowerCase().includes(term));
  $("inventoryCount").textContent = `${list.length} products`;
  $("inventoryRows").innerHTML = list.length ? list.map(p => `<tr><td class="mono">${escapeHtml(p.barcode)}</td><td><strong>${escapeHtml(p.name)}</strong></td><td>${money(p.price)}</td><td>${p.gstPercent || 0}%</td><td><span class="${Number(p.stock) <= 5 ? "stock-low" : "stock-ok"}">${p.stock}</span></td><td><button class="table-action" data-edit="${escapeAttr(p.barcode)}">Edit</button><button class="table-action danger-text" data-delete="${escapeAttr(p.barcode)}">Delete</button></td></tr>`).join("") : `<tr><td colspan="6" class="muted">No products found.</td></tr>`;
}
$("inventorySearch").addEventListener("input", renderInventory);
$("inventoryRows").addEventListener("click", async e => {
  const edit = e.target.closest("[data-edit]"); const del = e.target.closest("[data-delete]");
  if (edit) {
    const p = products.find(x => x.barcode === edit.dataset.edit); if (!p) return;
    editingBarcode = p.barcode; $("formBarcode").value = p.barcode; $("formName").value = p.name; $("formPrice").value = p.price; $("formGst").value = p.gstPercent || 0; $("formStock").value = p.stock; $("productModalTitle").textContent = "Edit product"; openModal("productModal");
  }
  if (del) {
    const p = products.find(x => x.barcode === del.dataset.delete); if (!p || !confirm(`Delete ${p.name}?`)) return;
    try { await deleteDoc(doc(productsCol, p.barcode)); toast("Product deleted."); loadInventory(); } catch { toast("Could not delete product.", "error"); }
  }
});

function startOfDay(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
function startOfMonth(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }
function startOfYear(d, fy) { return fy ? new Date(d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1, 3, 1) : new Date(d.getFullYear(), 0, 1); }
async function querySales(start) {
  const q = query(salesCol, where("createdAt", ">=", Timestamp.fromDate(start)), orderBy("createdAt", "desc"));
  const snap = await getDocs(q);
  return snap.docs.map(d => ({ id: d.id, ...d.data() }));
}
function sumSales(list) { return list.reduce((s, x) => s + Number(x.grandTotal || 0), 0); }
function billCount(list) { return `${list.length} ${list.length === 1 ? "bill" : "bills"}`; }
async function loadReports() {
  try {
    const now = new Date(), fy = $("financialYearToggle").checked;
    const [today, month, annual] = await Promise.all([querySales(startOfDay(now)), querySales(startOfMonth(now)), querySales(startOfYear(now, fy))]);
    $("todayRevenue").textContent = money(sumSales(today)); $("todayBills").textContent = billCount(today);
    $("monthRevenue").textContent = money(sumSales(month)); $("monthBills").textContent = billCount(month);
    $("yearRevenue").textContent = money(sumSales(annual)); $("yearBills").textContent = billCount(annual);
    $("paymentPeriodLabel").textContent = fy ? "Financial year to date" : "Calendar year to date";
    $("cashTotal").textContent = money(sumSales(annual.filter(x => x.paymentMode === "Cash")));
    $("upiTotal").textContent = money(sumSales(annual.filter(x => x.paymentMode === "UPI")));
    reportSales = annual;
    const recent = await getDocs(query(salesCol, orderBy("createdAt", "desc"), limit(30)));
    const rows = recent.docs.map(d => ({ id: d.id, ...d.data() }));
    $("recentBills").innerHTML = rows.length ? rows.map(s => {
      const date = s.createdAt?.toDate ? s.createdAt.toDate() : new Date();
      const count = (s.items || []).reduce((n, i) => n + Number(i.qty || 0), 0);
      return `<tr><td class="mono">${escapeHtml(s.id.slice(0, 10))}…</td><td>${date.toLocaleString("en-IN")}</td><td><span class="mode-chip">${escapeHtml(s.paymentMode)}</span></td><td>${count}</td><td><strong>${money(s.grandTotal)}</strong></td><td><button class="table-action" data-receipt="${escapeAttr(s.id)}">View / Reprint</button></td></tr>`;
    }).join("") : `<tr><td colspan="6" class="muted">No sales recorded yet.</td></tr>`;
    window._recentSales = rows;
  } catch (e) { console.error(e); toast("Reports could not be loaded. Check Firestore rules and indexes.", "error"); }
}
$("recentBills").addEventListener("click", e => {
  const b = e.target.closest("[data-receipt]"); if (!b) return;
  const sale = (window._recentSales || []).find(s => s.id === b.dataset.receipt); if (sale) { currentReceipt = sale; showReceipt(sale); }
});
$("refreshReports").addEventListener("click", loadReports);
$("financialYearToggle").addEventListener("change", loadReports);

document.querySelectorAll(".tab").forEach(tab => tab.addEventListener("click", () => {
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t === tab));
  document.querySelectorAll(".view").forEach(v => v.classList.remove("active"));
  $(`${tab.dataset.view}View`).classList.add("active");
  if (tab.dataset.view === "inventory") loadInventory();
  if (tab.dataset.view === "reports") loadReports();
}));
loadInventory();
restoreMobileScanner();
