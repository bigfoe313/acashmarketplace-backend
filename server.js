import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import fetch from "node-fetch";
import crypto from "crypto";
import Stripe from "stripe";
import cors from "cors";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config();

const app = express();
const PORT = process.env.PORT || 4000;
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// Log order API requests (method, route, and origin only; no customer data).
// This includes OPTIONS preflight requests so MetaMask-browser CORS failures are diagnosable.
app.use((req, res, next) => {
  if (req.path.startsWith("/api/orders/")) {
    console.log(`[ORDER API] ${req.method} ${req.path} origin=${req.headers.origin || "none"}`);
  }
  next();
});

app.use(
  cors({
    origin: [
      "https://bigfoe313.github.io",
      "https://www.acashmarketplace.com",
      "https://acashmarketplace.com",
      "https://acashcheckout.com",
    ],
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type"],
    optionsSuccessStatus: 204,
  })
);

app.use(express.json());

// AliExpress base URL
const ALIEXPRESS_BASE_URL = "https://api-sg.aliexpress.com/sync";

// --- Helper: generate signed AliExpress URL ---
function generateSignedUrl(params, secret) {
  const sortedKeys = Object.keys(params).sort();

  let signString = "";

  for (const key of sortedKeys) {
    const value = params[key];
    if (value !== undefined && value !== null && value !== "") {
      signString += key + String(value);
    }
  }

  const signature = crypto
    .createHash("md5") // 🔥 FIXED
    .update(secret + signString + secret)
    .digest("hex")
    .toUpperCase();

  const query = sortedKeys
    .map((k) => `${k}=${encodeURIComponent(params[k])}`)
    .join("&");

  return `${ALIEXPRESS_BASE_URL}?${query}&sign=${signature}`;
}

// --- Fetch shipping info per product ---
async function getShippingInfo(product) {
  const appKey = process.env.ALIEXPRESS_APP_KEY;
  const appSecret = process.env.ALIEXPRESS_APP_SECRET;

  const params = {
    app_key: appKey,
    app_signature: "placeholder",
    method: "aliexpress.affiliate.product.shipping.get",
    product_id: product.product_id,
    sku_id: product.sku_id || "",
    ship_to_country: "US",
    target_currency: "USD",
    target_sale_price: product.target_sale_price,
    target_language: "EN",
    tax_rate: product.tax_rate || 0,
    sign_method: "md5",
    timestamp: Date.now().toString(),
  };

  try {
    const url = generateSignedUrl(params, appSecret);
    const response = await fetch(url);
    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      return { shipping_fee: "0", min_delivery_days: "N/A", max_delivery_days: "N/A" };
    }
    const result =
      data.aliexpress_affiliate_product_shipping_get_response?.resp_result?.result || {};
    return {
      shipping_fee: result.shipping_fee || "0",
      min_delivery_days: result.min_delivery_days || "N/A",
      max_delivery_days: result.max_delivery_days || "N/A",
    };
  } catch (err) {
    return { shipping_fee: "0", min_delivery_days: "N/A", max_delivery_days: "N/A" };
  }
}

// --- Fetch SKU-specific details with one retry for transient API failures ---
async function getSkuDetails(productId, skuId) {
  const appKey = process.env.ALIEXPRESS_APP_KEY;
  const appSecret = process.env.ALIEXPRESS_APP_SECRET;
  const params = {
    app_key: appKey, app_signature: "placeholder",
    method: "aliexpress.affiliate.product.sku.detail.get",
    product_id: productId, ship_to_country: "US",
    target_currency: "USD", target_language: "EN",
    need_deliver_info: "No", sign_method: "md5",
    timestamp: Date.now().toString(),
  };
  if (skuId) params.sku_ids = skuId;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(generateSignedUrl(params, appSecret));
      const body = await response.text();
      if (!response.ok) throw new Error(`SKU API HTTP ${response.status}`);
      const data = JSON.parse(body);
      if (data.error_response) {
        const err = data.error_response;
        throw new Error(err.msg || err.message || "AliExpress SKU lookup error");
      }
      const skuInfo = data.aliexpress_affiliate_product_sku_detail_get_response?.result?.result
        ?.ae_item_sku_info?.traffic_sku_info_list?.[0] || {};
      const resolvedSkuId = skuInfo.sku_id || skuInfo.skuId || "";
      if (resolvedSkuId) {
        return { color: skuInfo.color || "", skuImage: skuInfo.sku_image_link || "", skuId: resolvedSkuId };
      }
      throw new Error("AliExpress returned no SKU identifier");
    } catch (err) {
      console.warn(`SKU lookup attempt ${attempt} failed for ${productId}:`, err.message);
      if (attempt === 2) return { color: "", skuImage: "", skuId: "", lookupFailed: true };
      await delay(350);
    }
  }
  return { color: "", skuImage: "", skuId: "", lookupFailed: true };
}

// --- Strict shipping lookup with one retry; missing shipping is never treated as free ---
async function getShippingInfoStrict(product) {
  const params = {
    app_key: process.env.ALIEXPRESS_APP_KEY, app_signature: "placeholder",
    method: "aliexpress.affiliate.product.shipping.get",
    product_id: product.product_id, sku_id: product.sku_id,
    ship_to_country: "US", target_currency: "USD",
    target_sale_price: product.target_sale_price,
    target_language: "EN", tax_rate: product.tax_rate || 0,
    sign_method: "md5", timestamp: Date.now().toString(),
  };

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(generateSignedUrl(params, process.env.ALIEXPRESS_APP_SECRET));
      const body = await response.text();
      if (!response.ok) throw new Error(`Shipping API HTTP ${response.status}`);
      const data = JSON.parse(body);
      if (data.error_response) {
        const err = data.error_response;
        throw new Error(err.msg || err.message || "AliExpress shipping lookup error");
      }
      const result = data.aliexpress_affiliate_product_shipping_get_response?.resp_result?.result;
      if (result && result.shipping_fee != null && result.shipping_fee !== "") {
        return {
          available: true, verified: true, shipping_fee: String(result.shipping_fee),
          min_delivery_days: result.min_delivery_days ?? "N/A",
          max_delivery_days: result.max_delivery_days ?? "N/A",
        };
      }
      // A successful response with no shipping option is a confirmed lack of a quote.
      return { available: false, verified: true, shipping_fee: null, min_delivery_days: "N/A", max_delivery_days: "N/A" };
    } catch (err) {
      console.warn(`Shipping lookup attempt ${attempt} failed for ${product.product_id}:`, err.message);
      if (attempt === 2) {
        return { available: false, verified: false, shipping_fee: null, min_delivery_days: "N/A", max_delivery_days: "N/A" };
      }
      await delay(350);
    }
  }
  return { available: false, verified: false, shipping_fee: null, min_delivery_days: "N/A", max_delivery_days: "N/A" };
}

// Fixed AliExpress IDs selected for the Everyday Essentials homepage carousel.
const EVERYDAY_ESSENTIALS_PRODUCT_IDS = [
  "3256812382161250",
  "3256812390960428",
  "3256812391580864",
  "3256812934185718",
  "3256811735544073",
  "3256813136336545",
  "3256808609409132",
  "3256813282704190",
  "3256811930742199",
  "3256813167798253"
];

// Use the operator-supplied image for this specific Everyday Essentials listing.
const EVERYDAY_ESSENTIALS_IMAGE_OVERRIDES = {
  "3256811930742199": "https://ae-pic-a1.aliexpress-media.com/kf/Sedcf5cced7ac46259cfd8e96e7f73c9dz.jpg_220x220q75.jpg",
};

// Product-specific fallback shipping amounts approved by the marketplace operator.
// These are used only when the live AliExpress shipping API provides no usable quote.
const EVERYDAY_ESSENTIALS_FALLBACK_SHIPPING = {
  "3256812382161250": "2.99",
  "3256812390960428": "2.99",
  "3256812391580864": "2.99",
  "3256812934185718": "0.00",
  "3256811735544073": "0.00",
  "3256813136336545": "1.99",
  "3256808609409132": "1.99",
  "3256813282704190": "1.99",
  "3256811930742199": "1.99",
  "3256813167798253": "1.99",
};

// Product-specific delivery estimates used independently for missing API min/max values.
const EVERYDAY_ESSENTIALS_FALLBACK_DELIVERY = {
  "3256812382161250": { min: "4", max: "13" },
  "3256812390960428": { min: "4", max: "13" },
  "3256812391580864": { min: "4", max: "13" },
  "3256812934185718": { min: "5", max: "12" },
  "3256811735544073": { min: "11", max: "20" },
  "3256813136336545": { min: "12", max: "22" },
  "3256808609409132": { min: "11", max: "20" },
  "3256813282704190": { min: "11", max: "20" },
  "3256811930742199": { min: "12", max: "22" },
  "3256813167798253": { min: "14", max: "20" },
};

// Run several product checks at once while limiting concurrent AliExpress requests.
async function mapWithConcurrency(items, limit, mapper) {
  const output = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        output[index] = await mapper(items[index]);
      } catch (error) {
        output[index] = { unavailable: { id: items[index], reason: `Product lookup failed: ${error.message || "Unknown error"}` } };
      }
    }
  });
  await Promise.all(workers);
  return output;
}

// Keep the most recently confirmed product details across catalog refreshes.
// Cached descriptive data may be shown during API outages, but never authorizes checkout.
const EVERYDAY_ESSENTIALS_CACHE_TTL_MS = 5 * 60 * 1000;
let everydayEssentialsCache = { expiresAt: 0, value: null, pending: null };
const everydayEssentialsLastKnown = new Map();

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function getEverydayEssentials() {
  const appKey = process.env.ALIEXPRESS_APP_KEY;
  const appSecret = process.env.ALIEXPRESS_APP_SECRET;
  if (!appKey || !appSecret) throw new Error("AliExpress credentials missing");

  const params = {
    app_key: appKey,
    app_signature: "placeholder",
    method: "aliexpress.affiliate.productdetail.get",
    product_ids: EVERYDAY_ESSENTIALS_PRODUCT_IDS.join(","),
    fields: "product_id,product_title,product_main_image_url,target_sale_price,sale_price,product_detail_url",
    target_currency: "USD",
    target_language: "EN",
    tracking_id: "acashmarketplace",
    country: "US",
    sign_method: "md5",
    timestamp: Date.now().toString(),
  };

  const response = await fetch(generateSignedUrl(params, appSecret));
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`AliExpress product-detail API HTTP ${response.status}: ${body.slice(0, 400)}`);
  }

  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw new Error(`AliExpress product-detail API returned non-JSON data: ${body.slice(0, 250)}`);
  }

  const detailResponse = data.aliexpress_affiliate_productdetail_get_response;
  if (data.error_response || !detailResponse) {
    const apiError = data.error_response || detailResponse?.resp_result;
    const errorCode = apiError?.code || apiError?.error_code || "";
    const message = apiError?.msg || apiError?.message || "AliExpress product-detail API returned no detail response";
    throw new Error(`${errorCode ? errorCode + ": " : ""}${message}`);
  }

  let products =
    detailResponse.resp_result?.result?.products?.product ||
    detailResponse.result?.products?.product ||
    detailResponse.resp_result?.products?.product ||
    [];
  if (!Array.isArray(products)) products = products ? [products] : [];

  const returnedById = new Map(products.map(item => [String(item.product_id), item]));
  const results = [];
  const unavailable = [];

  // Always return one catalog entry per curated ID. Missing or temporarily
  // unconfirmed SKU/shipping data affects purchase availability, not visibility.
  const outcomes = await mapWithConcurrency(EVERYDAY_ESSENTIALS_PRODUCT_IDS, 4, async (productId) => {
    const item = returnedById.get(String(productId));
    const previous = everydayEssentialsLastKnown.get(String(productId)) || null;

    // If the product-detail API omits an ID in this response, keep its last
    // known descriptive data. Do not infer that the listing was removed.
    if (!item) {
      const fallback = previous || {
        id: String(productId), sku_id: "", title: "Everyday Essential",
        price: null, image: EVERYDAY_ESSENTIALS_IMAGE_OVERRIDES[String(productId)] || "", supplier_url: `https://www.aliexpress.us/item/${productId}.html?gatewayAdapt=glo2usa`,
      };
      const product = {
        ...fallback, id: String(productId),
        image: EVERYDAY_ESSENTIALS_IMAGE_OVERRIDES[String(productId)] || fallback.image,
        available: false,
        shipping_fee: null, min_delivery_days: "N/A", max_delivery_days: "N/A",
        availability_reason: "AliExpress did not return current product details; purchase verification is pending",
      };
      return { product, unavailable: { id: productId, title: product.title, reason: product.availability_reason } };
    }

    const targetSalePrice = item.target_sale_price || item.sale_price || "";
    const skuDetails = await getSkuDetails(item.product_id, item.sku_id || previous?.sku_id || "");
    const skuId = item.sku_id || skuDetails.skuId || previous?.sku_id || "";
    const image = EVERYDAY_ESSENTIALS_IMAGE_OVERRIDES[String(productId)] || item.product_main_image_url || previous?.image || "";
    const title = item.product_title || previous?.title || "Everyday Essential";
    const price = targetSalePrice
      ? (Number(targetSalePrice) * 1.5).toFixed(2)
      : (previous?.price ?? null);

    // Save descriptive information as soon as it is returned, even if a
    // separate shipping verification request is temporarily unsuccessful.
    const knownDetails = {
      id: String(productId), sku_id: skuId, title, price, image,
      supplier_url: item.product_detail_url || previous?.supplier_url ||
        `https://www.aliexpress.us/item/${productId}.html?gatewayAdapt=glo2usa`,
    };
    if (title !== "Everyday Essential" || image || price !== null) {
      everydayEssentialsLastKnown.set(String(productId), knownDetails);
    }

    let unavailableReason = "";
    let shipping = { available: false, verified: false, shipping_fee: null, min_delivery_days: "N/A", max_delivery_days: "N/A" };

    if (!image || !price || !Number.isFinite(Number(price))) {
      unavailableReason = "Current product price or image could not be verified";
    } else if (!skuId) {
      unavailableReason = "Current product option could not be verified";
    } else {
      shipping = await getShippingInfoStrict({
        product_id: item.product_id, sku_id: skuId,
        target_sale_price: targetSalePrice || String(Number(price) / 1.5),
        tax_rate: item.tax_rate || 0,
      });
      if (!shipping.available) {
        const fallbackFee = EVERYDAY_ESSENTIALS_FALLBACK_SHIPPING[String(productId)];
        if (fallbackFee !== undefined) {
          // A configured operator-approved fee is the fallback when AliExpress
          // returns no quote or its shipping lookup is temporarily unavailable.
          shipping = {
            available: true,
            verified: false,
            shipping_fee: fallbackFee,
            min_delivery_days: "N/A",
            max_delivery_days: "N/A",
            source: "configured_fallback",
          };
        } else {
          unavailableReason = shipping.verified
            ? "No U.S. shipping option was returned for this product option"
            : "U.S. shipping verification is temporarily unavailable; please retry";
        }
      }
    }

    const fallbackDelivery = EVERYDAY_ESSENTIALS_FALLBACK_DELIVERY[String(productId)] || {};
    const minDeliveryDays = shipping.available && shipping.min_delivery_days !== "N/A" && shipping.min_delivery_days != null
      ? String(shipping.min_delivery_days)
      : (fallbackDelivery.min || "N/A");
    const maxDeliveryDays = shipping.available && shipping.max_delivery_days !== "N/A" && shipping.max_delivery_days != null
      ? String(shipping.max_delivery_days)
      : (fallbackDelivery.max || "N/A");

    const product = {
      ...knownDetails,
      shipping_fee: shipping.available ? shipping.shipping_fee : null,
      min_delivery_days: minDeliveryDays,
      max_delivery_days: maxDeliveryDays,
      available: !unavailableReason && shipping.available,
      availability_reason: unavailableReason,
      shipping_fee_source: shipping.source || (shipping.available ? "aliexpress_api" : null),
      delivery_estimate_source: (
        shipping.available &&
        shipping.min_delivery_days !== "N/A" && shipping.min_delivery_days != null &&
        shipping.max_delivery_days !== "N/A" && shipping.max_delivery_days != null
      ) ? "aliexpress_api" : "configured_fallback",
    };
    return {
      product,
      ...(unavailableReason ? { unavailable: { id: productId, title, reason: unavailableReason } } : {}),
    };
  });

  for (const outcome of outcomes) {
    if (outcome?.product) results.push(outcome.product);
    if (outcome?.unavailable) unavailable.push(outcome.unavailable);
  }
  return { results, unavailable, requested: EVERYDAY_ESSENTIALS_PRODUCT_IDS.length };
}

// --- AliExpress search ---
async function searchAliExpress(query, categoryId = "") {
  const appKey = process.env.ALIEXPRESS_APP_KEY;
  const appSecret = process.env.ALIEXPRESS_APP_SECRET;
  if (!appKey || !appSecret) throw new Error("App Key or Secret missing in .env");

  const params = {
    app_key: appKey,
    method: "aliexpress.affiliate.product.query",
    keywords: query,
    page_no: 1,
    page_size: 50,
    sort: "LAST_VOLUME_DESC",
    ship_to_country: "US",
    target_currency: "USD",
    target_language: "EN",
    tracking_id: "acashmarketplace",
    sign_method: "md5",
    timestamp: Date.now().toString(),
  };

  if (categoryId) {
    params.category_ids = String(categoryId);
  }

  console.log("PARAMS:", JSON.stringify(params, null, 2));
  console.log("APP KEY:", appKey);
  const url = generateSignedUrl(params, appSecret);
  const response = await fetch(url);
  const text = await response.text();

  // ✅ Add this line
  console.log("🌐 AliExpress API raw response snippet:", text.slice(0, 300));

  if (!response.ok) throw new Error(`AliExpress API error: ${response.status}`);
  if (!response.ok) throw new Error(`AliExpress API error: ${response.status}`);

  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error("Invalid JSON response from AliExpress");
  }

  let items =
    data?.aliexpress_affiliate_product_query_response
        ?.resp_result
        ?.result
        ?.products
        ?.product || [];

  if (!Array.isArray(items)) {
    items = [];
  }

  // filter out clothing/shoes
  items = items.filter((item) => {
    const firstLevel = item.first_level_category_name || "";
    const secondLevel = item.second_level_category_name || "";
    return !firstLevel.includes("Shoes") &&
           !firstLevel.includes("Clothing") &&
           !secondLevel.includes("Clothing");
  });

  // Improve relevance for broad searches. AliExpress sorts by sales volume, which
  // can otherwise place accessories (for example, smart-glasses charging cables)
  // ahead of the requested product.
  const normalizedQuery = String(query || "").toLowerCase();
  const accessoryIntent = /\b(charger|charging|cable|cord|adapter|case|cover|replacement|accessory|accessories|parts|strap|lens)\b/.test(normalizedQuery);
  const accessoryPattern = /\b(charger|charging cable|usb cable|charging cord|adapter|replacement cable|protective case|carrying case|accessory|accessories|replacement parts)\b/i;
  const queryTerms = normalizedQuery.match(/[a-z0-9]+/g) || [];
  const meaningfulTerms = queryTerms.filter((term) => term.length > 2);

  if (meaningfulTerms.length > 0) {
    items = items
      .map((item, index) => {
        const title = String(item.product_title || "").toLowerCase();
        const matchedTerms = meaningfulTerms.filter((term) => title.includes(term)).length;
        const accessoryPenalty = !accessoryIntent && accessoryPattern.test(title) ? 100 : 0;
        const phraseBonus = normalizedQuery.length > 3 && title.includes(normalizedQuery) ? 10 : 0;
        return { item, index, score: matchedTerms * 10 + phraseBonus - accessoryPenalty };
      })
      .filter(({ item, score }) => accessoryIntent || score > -50)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map(({ item }) => item);
  }

  const mappedProducts = await Promise.all(
    items.map(async (item) => {
      const shipping = await getShippingInfo(item);
      // never filter out product based on shipping
      return {
        id: item.product_id,
        sku_id: item.sku_id,
        title: item.product_title,
        price: (parseFloat(item.target_sale_price || 0) * 1.5).toFixed(2),
        image: item.product_main_image_url,
        shipping_fee: shipping.shipping_fee || "0",
        min_delivery_days: shipping.min_delivery_days || "N/A",
        max_delivery_days: shipping.max_delivery_days || "N/A",
      };
    })
  );

  return mappedProducts.filter((p) => p !== null);
}

// --- Retrieve AliExpress categories ---
let aliExpressCategoriesCache = null;

async function getAliExpressCategories() {
  if (aliExpressCategoriesCache) {
    return aliExpressCategoriesCache;
  }

  const appKey = process.env.ALIEXPRESS_APP_KEY;
  const appSecret = process.env.ALIEXPRESS_APP_SECRET;

  if (!appKey || !appSecret) {
    throw new Error("AliExpress credentials missing");
  }

  const params = {
    app_key: appKey,
    method: "aliexpress.affiliate.category.get",
    tracking_id: "acashmarketplace",
    sign_method: "md5",
    timestamp: Date.now().toString(),
  };

  const url = generateSignedUrl(params, appSecret);
  const response = await fetch(url);
  const responseText = await response.text();

  console.log("AliExpress category response:", responseText.slice(0, 1000));

  if (!response.ok) {
    throw new Error(`AliExpress category API error: ${response.status}`);
  }

  const data = JSON.parse(responseText);

  // Find the array containing category records
  function findCategoryArray(value) {
    if (!value || typeof value !== "object") return null;

    if (Array.isArray(value)) {
      if (
        value.length > 0 &&
        value.some(item =>
          item &&
          item.category_id != null &&
          item.category_name
        )
      ) {
        return value;
      }

      for (const item of value) {
        const result = findCategoryArray(item);
        if (result) return result;
      }
    } else {
      for (const item of Object.values(value)) {
        const result = findCategoryArray(item);
        if (result) return result;
      }
    }

    return null;
  }

  const categories = findCategoryArray(data);

  if (!categories) {
    throw new Error("Could not find category records in AliExpress response");
  }

  aliExpressCategoriesCache = categories;

  console.log(`Loaded ${categories.length} AliExpress categories`);

  return categories;
}


/* =======================
   GOOGLE SHEETS ORDER LEDGER + BASE USDC VERIFICATION
   ======================= */
const { google } = await import("googleapis");

const SHEET_ID = process.env.GOOGLE_SHEET_ID;
const SHEET_TAB = process.env.GOOGLE_SHEET_TAB || "Orders";
const BASE_RPC_URL = process.env.BASE_RPC_URL || "https://mainnet.base.org";
const BASE_CHAIN_ID = "0x2105";
const USDC_BASE_CONTRACT = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const MERCHANT_WALLET = "0xD87af162d1b74F628fae4B592Fe5D5f56E0ca630";
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

let sheetsClientPromise;
async function getSheetsClient() {
  if (!process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || !process.env.GOOGLE_PRIVATE_KEY || !SHEET_ID) {
    throw new Error("Google Sheets environment variables are not fully configured");
  }
  if (!sheetsClientPromise) {
    const auth = new google.auth.GoogleAuth({
      credentials: {
        client_email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
            private_key: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n"),
      },
      scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    });
    sheetsClientPromise = auth.getClient().then(authClient =>
      google.sheets({ version: "v4", auth: authClient })
    );
  }
  return sheetsClientPromise;
}

async function readOrderRows() {
  const sheets = await getSheetsClient();
  const response = await sheets.spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `${SHEET_TAB}!A:U`,
  });
  return response.data.values || [];
}

function moneyCents(value, fieldName) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > 100000) {
    throw new Error(`Invalid ${fieldName}`);
  }
  return Math.round(number * 100);
}
function dollars(cents) {
  return (cents / 100).toFixed(2);
}
function cleanText(value, max = 500) {
  return String(value ?? "").trim().slice(0, max);
}
function normalizeAddress(value) {
  return /^0x[a-fA-F0-9]{40}$/.test(String(value || "")) ? value.toLowerCase() : "";
}

async function rpc(method, params) {
  const response = await fetch(BASE_RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!response.ok) throw new Error(`Base RPC returned HTTP ${response.status}`);
  const body = await response.json();
  if (body.error) throw new Error(body.error.message || "Base RPC error");
  return body.result;
}

// Confirm the spreadsheet service account can read the configured Orders tab.
app.get("/api/orders/health", async (_req, res) => {
  try {
    const rows = await readOrderRows();
    res.json({ ok: true, tab: SHEET_TAB, rows: Math.max(0, rows.length - 1) });
  } catch (err) {
    console.error("Google Sheets health check failed:", err.message);
    res.status(503).json({ ok: false, error: "Google Sheets connection failed. Check Render credentials and share the sheet with the service account as Editor." });
  }
});

// Create a durable Pending order before the customer is asked to approve USDC.
app.post("/api/orders/pending", async (req, res) => {
  try {
    const body = req.body || {};
    const fullName = cleanText(body.fullName, 150);
    const email = cleanText(body.email, 200);
    const walletAddress = normalizeAddress(body.walletAddress);
    const state = cleanText(body.state, 2).toUpperCase();
    if (!fullName || !email || !/^\S+@\S+\.\S+$/.test(email) || !walletAddress ||
        !cleanText(body.address, 250) || !cleanText(body.city, 100) ||
        !/^[A-Z]{2}$/.test(state) || !cleanText(body.zip, 20)) {
      return res.status(400).json({ error: "Enter your name, valid email, Base wallet, shipping address, city, state, and ZIP code." });
    }

    const regular = moneyCents(body.regularPrice, "regular price");
    const discount = moneyCents(body.discountAmount, "discount");
    const discounted = moneyCents(body.discountedPrice, "discounted price");
    const shipping = moneyCents(body.shipping, "shipping");
    const tax = moneyCents(body.tax, "tax");
    const total = moneyCents(body.total, "total");
    if (regular <= 0 || discounted <= 0 || discount > regular ||
        regular - discount !== discounted || discounted + shipping + tax !== total || total <= 0) {
      return res.status(400).json({ error: "Order totals do not reconcile. Refresh checkout and try again." });
    }

    const orderId = `AC-${Date.now()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
    const row = [
      orderId, new Date().toISOString(), fullName, email, walletAddress,
      cleanText(body.productId, 100), cleanText(body.productDescription, 500), 1,
      dollars(regular), dollars(discount), dollars(discounted), dollars(shipping),
      dollars(tax), dollars(total), "USDC on Base", "", "", "Pending",
      "Unfulfilled", "", "Created; awaiting Base USDC payment",
    ];

    const sheets = await getSheetsClient();
    await sheets.spreadsheets.values.append({
      spreadsheetId: SHEET_ID,
      range: `${SHEET_TAB}!A:U`,
      valueInputOption: "RAW",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: [row] },
    });

    res.status(201).json({
      orderId,
      amountUsd: dollars(total),
      amountBaseUnits: String(BigInt(total) * 10000n),
      chainId: 8453,
      usdcContract: USDC_BASE_CONTRACT,
      merchantWallet: MERCHANT_WALLET,
    });
  } catch (err) {
    console.error("Pending order creation failed:", err);
    res.status(500).json({ error: "Unable to create order. Please try again before paying." });
  }
});

// Verify the mined Base receipt on the server; never trust a browser-supplied tx hash alone.
app.post("/api/orders/confirm-usdc", async (req, res) => {
  try {
    const orderId = cleanText(req.body?.orderId, 100);
    const txHash = cleanText(req.body?.txHash, 66).toLowerCase();
    const payer = normalizeAddress(req.body?.payerAddress);
    if (!orderId || !/^0x[a-f0-9]{64}$/.test(txHash) || !payer) {
      return res.status(400).json({ error: "Order ID, transaction hash, and payer wallet are required." });
    }

    const rows = await readOrderRows();
    const rowIndex = rows.findIndex((row, index) => index > 0 && row[0] === orderId);
    if (rowIndex < 1) return res.status(404).json({ error: "Order not found." });
    const order = rows[rowIndex];
    if (String(order[17] || "").toLowerCase() === "paid") {
      if (String(order[16] || "").toLowerCase() === txHash) {
        return res.json({ ok: true, orderId, status: "Paid", alreadyConfirmed: true });
      }
      return res.status(409).json({ error: "This order has already been paid." });
    }
    if (normalizeAddress(order[4]) !== payer) {
      return res.status(400).json({ error: "Connected wallet does not match the wallet on this order." });
    }
    const duplicate = rows.some((row, index) => index > 0 &&
      String(row[16] || "").toLowerCase() === txHash);
    if (duplicate) return res.status(409).json({ error: "This transaction hash has already been used." });

    const chainId = await rpc("eth_chainId", []);
    if (String(chainId).toLowerCase() !== BASE_CHAIN_ID) {
      return res.status(400).json({ error: "Base network verification failed." });
    }
    const receipt = await rpc("eth_getTransactionReceipt", [txHash]);
    if (!receipt) return res.status(409).json({ error: "Transaction is not yet mined. Wait briefly and retry verification." });
    if (receipt.status !== "0x1") return res.status(400).json({ error: "The blockchain transaction failed." });

    const expectedAmount = BigInt(moneyCents(order[13], "order total")) * 10000n;
    const payerTopic = `0x${payer.slice(2).toLowerCase().padStart(64, "0")}`;
    const merchantTopic = `0x${MERCHANT_WALLET.slice(2).toLowerCase().padStart(64, "0")}`;
    const validTransfer = (receipt.logs || []).some(log =>
      String(log.address || "").toLowerCase() === USDC_BASE_CONTRACT.toLowerCase() &&
      String(log.topics?.[0] || "").toLowerCase() === TRANSFER_TOPIC &&
      String(log.topics?.[1] || "").toLowerCase() === payerTopic &&
      String(log.topics?.[2] || "").toLowerCase() === merchantTopic &&
      BigInt(log.data || "0x0") === expectedAmount
    );
    if (!validTransfer) {
      return res.status(400).json({ error: "No matching USDC payment to the marketplace wallet was found in this transaction." });
    }

    const sheets = await getSheetsClient();
    const sheetRowNumber = rowIndex + 1;
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `${SHEET_TAB}!O${sheetRowNumber}:R${sheetRowNumber}`,
      valueInputOption: "RAW",
      requestBody: { values: [["USDC on Base", dollars(moneyCents(order[13], "order total")), txHash, "Paid"]] },
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `${SHEET_TAB}!U${sheetRowNumber}`,
      valueInputOption: "RAW",
      requestBody: { values: [[`Verified Base transaction ${txHash}`]] },
    });

    res.json({ ok: true, orderId, status: "Paid", txHash });
  } catch (err) {
    console.error("USDC payment verification failed:", err);
    res.status(500).json({ error: "Payment verification could not be completed. Your order has not been marked paid." });
  }
});

/* =======================
   API ROUTES
   ======================= */

// Search products
app.get("/api/search", async (req, res) => {
  const query = req.query.q || "";
  const categoryId = req.query.categoryId || "";

  if (!query && !categoryId) {
    return res.status(400).json({ error: "Query or category is required" });
  }

  try {
    const products = await searchAliExpress(query, categoryId);

    res.json({
      query,
      categoryId,
      results: products
    });
  } catch (err) {
    console.error("API Error:", err);
    res.status(500).json({ error: "Failed to fetch products" });
  }
});

// Retrieve the fixed Everyday Essentials catalog using AliExpress product IDs.
app.get("/api/everyday-essentials", async (_req, res) => {
  try {
    const now = Date.now();
    if (everydayEssentialsCache.value && everydayEssentialsCache.expiresAt > now) {
      res.set("Cache-Control", "public, max-age=60");
      return res.json(everydayEssentialsCache.value);
    }
    if (!everydayEssentialsCache.pending) {
      everydayEssentialsCache.pending = getEverydayEssentials()
        .then(catalog => {
          everydayEssentialsCache = { value: catalog, expiresAt: Date.now() + EVERYDAY_ESSENTIALS_CACHE_TTL_MS, pending: null };
          return catalog;
        })
        .catch(error => {
          everydayEssentialsCache.pending = null;
          throw error;
        });
    }
    const catalog = await everydayEssentialsCache.pending;
    res.set("Cache-Control", "public, max-age=60");
    res.json(catalog);
  } catch (err) {
    console.error("Everyday Essentials API error:", err.message);
    res.status(502).json({ error: "Unable to retrieve Everyday Essentials from AliExpress", details: err.message });
  }
});

// --- Get categories ---
app.get("/api/categories", async (req, res) => {
  try {
    const categories = await getAliExpressCategories();

    res.json({
      total: categories.length,
      categories
    });
  } catch (err) {
    console.error("Category API Error:", err);

    res.status(500).json({
      error: "Failed to fetch AliExpress categories"
    });
  }
});

// SKU details
app.post("/api/sku-details", async (req, res) => {
  const { productId, skuId } = req.body;
  try {
    const skuDetails = await getSkuDetails(productId, skuId);
    res.json(skuDetails);
  } catch (err) {
    res.status(500).json({ color: "", skuImage: "" });
  }
});

// Stripe checkout with safe sales tax handling
app.post("/api/cart/add", async (req, res) => {
  try {
    const { title, price, shipping_fee, stateSalesTax, image, productId, skuId } = req.body;

    // Get SKU details (color + SKU image)
    const skuDetails = await getSkuDetails(productId, skuId);
    const color = skuDetails.color || "";
    const skuImage = skuDetails.skuImage || image;

    // Convert amounts to numbers and cents
    const baseAmount = Math.round((Number(price) + Number(shipping_fee)) * 100);

    // Safely parse sales tax, default to 0 if invalid
    const taxAmount = Number.isFinite(Number(stateSalesTax))
      ? Math.round(Number(stateSalesTax) * 100)
      : 0;

    // Build line items for Stripe
    const line_items = [
      {
        price_data: {
          currency: "usd",
          product_data: {
            name: `${title} ${productId}${color ? ` | ${color}` : ""}`,
            images: [skuImage],
          },
          unit_amount: baseAmount,
        },
        quantity: 1,
      },
    ];

    // Include sales tax as a separate line item if > 0
    if (taxAmount > 0) {
      line_items.push({
        price_data: {
          currency: "usd",
          product_data: { name: "Sales Tax" },
          unit_amount: taxAmount,
        },
        quantity: 1,
      });
    }

    // Create Stripe checkout session
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ["card"],
      mode: "payment",
      line_items,
shipping_address_collection: {
  allowed_countries: ['US']
},
      success_url: process.env.SUCCESS_URL || "https://www.acashmarketplace.com/success.html",
      cancel_url: process.env.CANCEL_URL || "https://www.acashmarketplace.com/cancel.html",
    });

    res.json({ url: session.url });
  } catch (err) {
    console.error("Stripe session error:", err);
    res.status(500).json({ error: "Failed to create checkout session" });
  }
});

// MetaMask checkout
app.post("/api/metamask-checkout", async (req, res) => {
  try {
    const { title, price, shipping_fee, image, productId, skuId } = req.body;
    const skuDetails = await getSkuDetails(productId, skuId);
    const color = skuDetails.color || "";
    const skuImage = skuDetails.skuImage || image;

    const basePrice = parseFloat(price);
    const shipping = parseFloat(shipping_fee) || 0;
    const discountTotal = basePrice * 0.9;
    const total = discountTotal + shipping;

    let normalizedImage = skuImage || image;
    if (normalizedImage) normalizedImage = normalizedImage.split("?")[0];
    if (normalizedImage && !normalizedImage.startsWith("http")) {
      normalizedImage = `https:${normalizedImage}`;
    }

    const cart = {
      title,
      productId,
      color,
      image: normalizedImage?.replace(/ /g, "%20"),
      price: basePrice,
      shipping,
      total,
      discountTotal: discountTotal.toFixed(2),
    };

    res.json({ cart });
  } catch (err) {
    res.status(500).json({ error: "Failed to build MetaMask checkout cart" });
  }
});

// ✅ New image proxy endpoint
app.get("/api/image-proxy", async (req, res) => {
  try {
    const url = req.query.url;
    if (!url) return res.status(400).send("Missing url query");

    const response = await fetch(url);
    if (!response.ok) return res.status(502).send("Failed to fetch image");

    const contentType = response.headers.get("content-type") || "image/jpeg";
    res.set("Content-Type", contentType);
    const buffer = await response.arrayBuffer();
    res.send(Buffer.from(buffer));
  } catch (err) {
    console.error("Image proxy error:", err);
    res.status(500).send("Image proxy failed");
  }
});

// --- healthcheck ---
app.get("/", (req, res) => {
  res.json({ status: "Backend API is running ✅" });
});

app.listen(PORT, () => {
  console.log(`🚀 API server running on port ${PORT}`);
});
