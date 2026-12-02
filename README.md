# Department Store POS

A responsive Firebase Hosting + Cloud Firestore POS starter built with plain HTML, CSS and JavaScript modules.

## Included
- Billing Counter, Inventory Manager, Revenue & Reports
- html5-qrcode camera scanning (EAN/UPC/QR where supported by the device/browser)
- 1.5-second scan cooldown, beep and green scan feedback
- Shared `active_cart/current_counter` listener for phone ↔ laptop sync
- Firestore offline IndexedDB persistence attempt
- Product CRUD, Cash/UPI checkout, atomic stock deduction + sale + cart clear
- Receipt printing and recent bill reprint
- Today / month / calendar year or Indian financial year reporting

## 1. Create Firebase project
1. Create a project at https://console.firebase.google.com/
2. Add a Web App and copy its Firebase configuration.
3. Paste the values into `public/firebase-config.js`.
4. Create a Cloud Firestore database (production mode is recommended).
5. Enable Firebase Hosting.

## 2. Firestore collections
The app creates/uses these exact paths:
- `products/{barcode}`: `barcode`, `name`, `price`, `gstPercent`, `stock`
- `active_cart/current_counter`: `items`, `updatedAt`
- `sales/{autoId}`: `items`, `subtotal`, `gstTotal`, `grandTotal`, `paymentMode`, `createdAt`

## 3. Security — important before live use
The included `firestore.rules` is intentionally marked DEVELOPMENT ONLY and is open for quick testing. It is NOT safe for a real store: anyone who can load the site could read/change stock, carts and sales. Do not use it with real business data.

Before going live:
- Enable Firebase Authentication (for example, Email/Password).
- Restrict products and sales reads/writes to authenticated staff.
- Restrict the shared cart to your authorized staff accounts.
- For stronger checkout integrity, move checkout into a trusted Cloud Function / server endpoint. Client-side transactions are useful for this starter but are not a security boundary.
- Never publish service-account credentials in browser code.

## 4. Run locally
Because this uses JavaScript modules and camera APIs, serve it over localhost (not by opening `index.html` directly). For example:
```bash
npm install -g firebase-tools
firebase login
firebase emulators:start --only hosting,firestore
```
Or use any local static server. Configure the emulator connection in `public/app.js` if using emulators.

## 5. Deploy to Firebase Hosting
Install Node.js, then:
```bash
npm install -g firebase-tools
firebase login
firebase init hosting
# Select the existing project; set public directory to: public
# Configure as a single-page app: No
firebase deploy --only hosting
```
If you already use this `firebase.json`, you can simply run:
```bash
firebase deploy --only hosting
```

## 6. Phone camera
- Open the deployed HTTPS Hosting URL on the phone.
- Allow camera permission.
- Tap Start Camera and select rear camera if the browser asks.
- Add the same URL on the counter laptop. Both devices must use the same Firebase project.
- Camera access generally requires HTTPS or localhost.

## 7. GST calculation
This starter treats `price` as the pre-GST unit price and adds GST on top. If your shelf prices are GST-inclusive, the calculation should be changed to extract GST from the inclusive price instead.

## 8. Reports
Revenue queries use `createdAt >= startOfPeriod` with descending timestamp order. Firestore may ask you to create a composite index for a query; follow the index-creation link in the browser console if prompted. Monthly and annual summaries are year-to-date within their respective period. Financial year starts on April 1.

## Notes
- A single shared active cart means only one counter bill can be open at a time. For multiple independent checkout counters, use a separate cart document ID per counter.
- `enableIndexedDbPersistence` can fail if multiple tabs are open or persistence is unsupported; the app continues online.
- The scanner supports formats exposed by the browser camera and html5-qrcode. Very dense/poor-quality printed barcodes may need improved lighting or a dedicated scanner.
