const express = require('express');
const router = express.Router();

const CentralInventory = require('../models/CentralInventory');
const Product = require('../models/Product');
const CentralOrderItem = require('../models/CentralOrderItem');
const InventoryTransaction = require('../models/InventoryTransaction');
const StockReceipt = require('../models/StockReceipt');
const StockAdjustmentRequest = require('../models/StockAdjustmentRequest');
const Store = require('../models/Store');
const InventoryMergeGroup = require('../models/InventoryMergeGroup');
const FinanceEntry = require('../models/FinanceEntry');
const {
  buildMasterSku,
  resolveStockTarget,
  updateTargetStock,
  setTargetLowStockLimit
} = require('../services/inventoryStockTargetService');

function toNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function toCsv(rows = [], headers = []) {
  const safe = (value) => {
    const text = value === null || value === undefined ? '' : String(value);
    return `"${text.replace(/"/g, '""')}"`;
  };
  const headerLine = headers.map((item) => safe(item.label)).join(',');
  const body = rows.map((row) => headers.map((item) => safe(row[item.key])).join(',')).join('\n');
  return `${headerLine}\n${body}`;
}

function startOfDay(input) {
  const date = new Date(input);
  date.setHours(0, 0, 0, 0);
  return date;
}

function endOfDay(input) {
  const date = new Date(input);
  date.setHours(23, 59, 59, 999);
  return date;
}

function normalizeDateInput(value) {
  const date = value ? new Date(value) : new Date();
  if (Number.isNaN(date.getTime())) return new Date();
  return date;
}

// Synchronize purchasing cost to Products, CentralOrderItems, and FinanceEntries
async function syncFinanceCostForSku(sku, unitCost, productName = '') {
  if ((!sku && !productName) || unitCost <= 0) return 0;
  try {
    const trimmed = String(sku || '').trim();
    const cleanName = String(productName || '').trim();
    const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    const candidateStrings = new Set();
    if (trimmed) {
      candidateStrings.add(trimmed);
      candidateStrings.add(trimmed.replace(/\s+/g, '-'));
      candidateStrings.add(trimmed.replace(/[-_]+/g, ' '));
      const strippedSuffix = trimmed.replace(/[-_\s]\d+$/, '').trim();
      if (strippedSuffix && strippedSuffix !== trimmed) {
        candidateStrings.add(strippedSuffix);
      }
    }

    const regexList = Array.from(candidateStrings).filter(Boolean).map((s) => new RegExp(`^${escapeRegex(s)}$`, 'i'));
    const orQueries = regexList.map((rgx) => ({ seller_sku: rgx }));
    regexList.forEach((rgx) => {
      orQueries.push({ lazada_sku: rgx });
    });

    // 1. Update Product catalog purchase price strictly by SKU
    const prodOr = regexList.map((rgx) => ({ sku: rgx }));
    if (prodOr.length > 0) {
      await Product.updateMany({ $or: prodOr }, { $set: { purchase_price: unitCost } });
    }

    // 2. Update CentralInventory items across stores to keep prices synchronized
    if (orQueries.length > 0) {
      await CentralInventory.updateMany(
        { $or: orQueries },
        { $set: { purchase_price: unitCost, cost_price: unitCost } }
      );
    }

    // 3. Update CentralOrderItem records
    if (orQueries.length > 0) {
      const orderItems = await CentralOrderItem.find({ $or: orQueries });
      for (const orderItem of orderItems) {
        const itemUnitPrice = toNumber(orderItem.unit_price, 0);
        const itemQty = toNumber(orderItem.quantity, 1);
        const itemRev = itemUnitPrice * itemQty;
        const itemCost = unitCost * itemQty;
        orderItem.cost_price = unitCost;
        orderItem.profit = itemRev - itemCost;
        orderItem.profit_margin = itemRev > 0 ? Number((((itemRev - itemCost) / itemRev) * 100).toFixed(2)) : 0;
        orderItem.profit_ready = true;
        await orderItem.save();
      }
    }

    // 4. Update FinanceEntry order records across all statements
    let count = 0;
    if (orQueries.length > 0) {
      const financeEntries = await FinanceEntry.find({
        $or: orQueries,
        entry_type: 'order'
      });

      for (const entry of financeEntries) {
        if (entry.is_penalty || entry.is_penalty_refund) continue;
        const isReturn = /return|cancel/i.test(entry.order_status || '');
        const qty = entry.quantity > 0 ? entry.quantity : 1;
        const totalCost = isReturn ? 0 : Number((unitCost * qty).toFixed(2));
        const netProfit = isReturn
          ? Number((entry.net_settlement || 0).toFixed(2))
          : Number(((entry.net_settlement || 0) - totalCost).toFixed(2));

        entry.cost_price = unitCost;
        entry.total_cost = totalCost;
        entry.net_profit = netProfit;
        entry.profit_ready = true;
        entry.matched_by = `central_inventory_sync:${trimmed || cleanName}`;
        await entry.save();
        count++;
      }
    }

    // 5. Trigger auto-match for any other uncosted entries
    try {
      const financeRoutes = require('./financeRoutes');
      if (typeof financeRoutes.autoMatchUncostedFinanceEntries === 'function') {
        await financeRoutes.autoMatchUncostedFinanceEntries(1000);
      }
    } catch (_) {}

    return count;
  } catch (err) {
    console.warn(`[CentralInventory] syncFinanceCostForSku error for SKU ${sku}:`, err.message);
    return 0;
  }
}

async function findInventoryByPayload({ inventory_id, product_id, store_id, seller_sku, product_name }) {
  if (inventory_id) {
    return CentralInventory.findById(inventory_id);
  }

  if (product_id) {
    return CentralInventory.findById(product_id);
  }

  if (store_id && seller_sku) {
    return CentralInventory.findOneAndUpdate(
      { store_id, seller_sku: String(seller_sku).trim() },
      {
        $setOnInsert: {
          store_id,
          seller_sku: String(seller_sku).trim(),
          product_name: String(product_name || seller_sku).trim(),
          original_product_name: String(product_name || seller_sku).trim(),
          display_title: String(product_name || seller_sku).trim(),
          image_url: '',
          stock: 0,
          reserved_stock: 0,
          low_stock_limit: 5
        },
        $set: product_name ? { product_name: String(product_name).trim(), original_product_name: String(product_name).trim(), display_title: String(product_name).trim() } : {}
      },
      { upsert: true, returnDocument: 'after' }
    );
  }

  return null;
}

function makeInventoryRow(item, extra = {}) {
  const stock = toNumber(item.stock, 0);
  const reserved = toNumber(item.reserved_stock, 0);
  const purchasePrice = toNumber(item.purchase_price || item.cost_price, 0);
  const costPrice = toNumber(item.cost_price || item.purchase_price, 0);
  const sellingPrice = toNumber(item.selling_price, 0);
  const margin = sellingPrice > 0 && costPrice > 0
    ? Number((((sellingPrice - costPrice) / sellingPrice) * 100).toFixed(2))
    : toNumber(item.profit_margin, 0);

  return {
    _id: item._id,
    inventory_id: item.inventory_id || item._id,
    store_id: item.store_id?._id || item.store_id,
    store_name: item.store_id?.name || item.store_name || '-',
    store_code: item.store_id?.code || item.store_code || '-',
    product_name: item.product_name || item.seller_sku,
    original_title: item.original_product_name || item.product_name || item.seller_sku,
    display_title: item.display_title || item.product_name || item.seller_sku,
    image_url: item.image_url || '',
    variation_name: item.variation_name || '',
    seller_sku: item.seller_sku,
    master_sku: item.master_sku || item.seller_sku,
    stock,
    reserved_stock: reserved,
    available_stock: Math.max(stock - reserved, 0),
    low_stock_limit: toNumber(item.low_stock_limit, 5),
    purchase_price: purchasePrice,
    cost_price: costPrice,
    selling_price: sellingPrice,
    profit_margin: margin,
    mapped_sku_count: 1,
    mapped_skus_text: (item.store_id?.code || item.store_code || '-') + ':' + item.seller_sku,
    stores_involved: 1,
    source_inventory_ids: [String(item._id)],
    is_merged: false,
    updatedAt: item.updatedAt || item.createdAt,
    ...extra
  };
}

function normalizeSearch(value = '') {
  return String(value || '').trim().toLowerCase();
}

function rowMatchesSearch(row, query) {
  const search = normalizeSearch(query);
  if (!search) return true;
  return [
    row.product_name,
    row.display_title,
    row.original_title,
    row.seller_sku,
    row.master_sku,
    row.store_name,
    row.store_code,
    row.mapped_skus_text
  ].some((value) => String(value || '').toLowerCase().includes(search));
}

function makeMergedInventoryRow(group, items) {
  const first = items[0] || {};
  const stock = toNumber(group.stock, toNumber(first.stock, 0));
  const reserved = toNumber(group.reserved_stock, 0);
  const lowStockLimit = toNumber(group.low_stock_limit, toNumber(first.low_stock_limit, 5));
  const title = group.title || first.display_title || first.product_name || first.seller_sku || 'Merged Product';
  const masterSku = group.master_sku || buildMasterSku(title, group._id);
  const stores = new Map();
  const skuTexts = [];

  const donor = items.find((item) => toNumber(item.cost_price, 0) > 0 || toNumber(item.purchase_price, 0) > 0) || first;
  const costPrice = toNumber(donor.cost_price ?? donor.purchase_price, 0);
  const purchasePrice = toNumber(donor.purchase_price ?? donor.cost_price, 0);
  const sellingPrice = toNumber(donor.selling_price, 0);
  const profitMargin = toNumber(donor.profit_margin, 0);

  for (const item of items) {
    const storeId = String(item.store_id?._id || item.store_id || '');
    const code = item.store_id?.code || item.store_code || '-';
    if (storeId) stores.set(storeId, code);
    skuTexts.push(code + ':' + item.seller_sku);
  }

  return makeInventoryRow(
    {
      _id: group._id,
      inventory_id: group._id,
      store_id: first.store_id,
      product_name: title,
      original_product_name: title,
      display_title: title,
      image_url: group.image_url || first.image_url || '',
      seller_sku: masterSku,
      master_sku: masterSku,
      stock,
      reserved_stock: reserved,
      low_stock_limit: lowStockLimit,
      purchase_price: purchasePrice,
      cost_price: costPrice,
      selling_price: sellingPrice,
      profit_margin: profitMargin,
      updatedAt: group.updatedAt || first.updatedAt || first.createdAt
    },
    {
      is_merged: true,
      merge_group_id: group._id,
      mapped_sku_count: items.length,
      mapped_skus_text: skuTexts.join(' • '),
      stores_involved: stores.size || 1,
      source_inventory_ids: items.map((item) => String(item._id))
    }
  );
}

async function getInventoryRows({ search = '', lowStockOnly = false, storeId = '' } = {}) {
  const query = {
    is_archived: { $ne: true },
    is_deleted: { $ne: true },
    status: { $nin: ['archived', 'inactive', 'deleted', 'suspended', 'draft', 'offline', 'disabled', 'rejected', 'deactivated'] }
  };
  if (storeId) query.store_id = storeId;
  if (search?.trim()) {
    query.$or = [
      { product_name: { $regex: search.trim(), $options: 'i' } },
      { display_title: { $regex: search.trim(), $options: 'i' } },
      { seller_sku: { $regex: search.trim(), $options: 'i' } }
    ];
  }

  const [items, groups] = await Promise.all([
    CentralInventory.find(query)
      .populate('store_id', 'name code')
      .sort({ updatedAt: -1, createdAt: -1 })
      .lean(),
    InventoryMergeGroup.find({})
      .populate({ path: 'inventory_ids', populate: { path: 'store_id', select: 'name code' } })
      .sort({ updatedAt: -1, createdAt: -1 })
      .lean()
  ]);

  const groupedInventoryIds = new Set();
  const mergedRows = [];

  for (const group of groups) {
    const groupItems = (group.inventory_ids || [])
      .filter((item) => item && (!storeId || String(item.store_id?._id || item.store_id) === String(storeId)));
    if (groupItems.length < 2 && !storeId) {
      continue;
    }
    for (const item of groupItems) groupedInventoryIds.add(String(item._id));
    if (groupItems.length > 0) mergedRows.push(makeMergedInventoryRow(group, groupItems));
  }

  const seenSkus = new Set();
  for (const row of mergedRows) {
    if (row.master_sku) seenSkus.add(String(row.master_sku).toLowerCase().trim());
    if (row.seller_sku) seenSkus.add(String(row.seller_sku).toLowerCase().trim());
  }

  const singleRows = [];
  const singleRowsBySku = new Map();

  for (const item of items) {
    if (groupedInventoryIds.has(String(item._id))) continue;
    const skuKey = String(item.seller_sku || '').toLowerCase().trim();
    if (skuKey && seenSkus.has(skuKey)) {
      continue;
    }

    if (storeId) {
      singleRows.push(makeInventoryRow(item));
    } else {
      if (!singleRowsBySku.has(skuKey)) {
        singleRowsBySku.set(skuKey, item);
      } else {
        const existing = singleRowsBySku.get(skuKey);
        // Prefer the record that has positive stock or higher stock
        if (toNumber(item.stock, 0) > toNumber(existing.stock, 0)) {
          singleRowsBySku.set(skuKey, item);
        }
      }
    }
  }

  if (!storeId) {
    for (const item of singleRowsBySku.values()) {
      singleRows.push(makeInventoryRow(item));
    }
  }

  let rows = [...mergedRows, ...singleRows].filter((row) => rowMatchesSearch(row, search));
  if (lowStockOnly) rows = rows.filter((item) => item.stock <= item.low_stock_limit);
  rows.sort((a, b) => toNumber(a.stock, 0) - toNumber(b.stock, 0));
  return rows;
}

async function getRecentRestocks(limit = 20, storeId = '') {
  const query = {};
  if (storeId) query.store_id = storeId;
  const rows = await StockReceipt.find(query)
    .populate('store_id', 'name code')
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean();

  return rows.map((item) => ({
    _id: item._id,
    inventory_id: item.inventory_id,
    store_id: item.store_id?._id || item.store_id,
    store_name: item.store_id?.name || '-',
    store_code: item.store_id?.code || '-',
    product_name: item.product_name || item.seller_sku || '-',
    seller_sku: item.seller_sku || '-',
    master_sku: item.seller_sku || '-',
    receipt_type: item.receipt_type || 'purchase',
    quantity: toNumber(item.quantity, 0),
    unit_cost: toNumber(item.unit_cost, 0),
    total_cost: toNumber(item.quantity, 0) * toNumber(item.unit_cost, 0),
    supplier_name: item.supplier_name || '-',
    invoice_number: item.invoice_number || '-',
    warehouse_note: item.warehouse_note || '',
    note: item.note || '',
    created_by: item.created_by || 'admin',
    createdAt: item.createdAt
  }));
}

async function getTransactions({ storeId = '', sellerSku = '', limit = 100 }) {
  const query = {};
  if (storeId) query.store_id = storeId;
  if (sellerSku?.trim()) query.seller_sku = sellerSku.trim();

  const rows = await InventoryTransaction.find(query)
    .populate('store_id', 'name code')
    .sort({ createdAt: -1 })
    .limit(Math.min(500, Math.max(1, Number(limit) || 100)))
    .lean();

  return rows.map((item) => ({
    _id: item._id,
    inventory_id: item.inventory_id,
    store_id: item.store_id?._id || item.store_id,
    store_name: item.store_id?.name || '-',
    store_code: item.store_id?.code || '-',
    seller_sku: item.seller_sku,
    master_sku: item.master_sku || item.seller_sku,
    product_name: item.product_name || item.seller_sku,
    transaction_type: item.transaction_type,
    quantity: item.quantity,
    stock_before: item.stock_before,
    stock_after: item.stock_after,
    note: item.note,
    createdAt: item.createdAt,
    external_order_id: item.external_order_id,
    external_order_item_id: item.external_order_item_id
  }));
}

async function getDailyReport(dateInput, search = '', storeId = '') {
  const date = normalizeDateInput(dateInput);
  const startDate = startOfDay(date);
  const endDate = endOfDay(date);

  const txQuery = { createdAt: { $gte: startDate, $lte: endDate } };
  if (storeId) txQuery.store_id = storeId;
  if (search?.trim()) {
    txQuery.$or = [
      { seller_sku: { $regex: search.trim(), $options: 'i' } },
      { product_name: { $regex: search.trim(), $options: 'i' } },
      { note: { $regex: search.trim(), $options: 'i' } }
    ];
  }

  const transactions = await InventoryTransaction.find(txQuery).sort({ createdAt: -1 }).lean();
  const map = new Map();

  for (const tx of transactions) {
    const sku = tx.master_sku || tx.seller_sku || 'UNKNOWN';
    const rowKey = sku;
    if (!map.has(rowKey)) {
      map.set(rowKey, {
        store_id: tx.store_id,
        product_name: tx.product_name || sku,
        master_sku: sku,
        sold_qty: 0,
        restored_qty: 0,
        manual_add_qty: 0,
        manual_deduct_qty: 0,
        opening_stock: null,
        closing_stock: null
      });
    }

    const row = map.get(rowKey);
    const qty = Math.abs(toNumber(tx.quantity, 0));

    if (tx.transaction_type === 'order_deduct') row.sold_qty += qty;
    if (tx.transaction_type === 'cancel_restore') row.restored_qty += qty;
    if (tx.transaction_type === 'manual_add' || tx.transaction_type === 'adjustment_approved' && tx.stock_after > tx.stock_before) row.manual_add_qty += qty;
    if (tx.transaction_type === 'manual_deduct' || tx.transaction_type === 'adjustment_approved' && tx.stock_after < tx.stock_before) row.manual_deduct_qty += qty;

    if (row.closing_stock === null) row.closing_stock = toNumber(tx.stock_after, 0);
    row.opening_stock = toNumber(tx.stock_before, 0);
  }

  const rows = Array.from(map.values()).map((item) => ({
    ...item,
    opening_stock: item.opening_stock === null ? 0 : item.opening_stock,
    closing_stock: item.closing_stock === null ? 0 : item.closing_stock
  }));

  const totals = rows.reduce((acc, item) => {
    acc.products += 1;
    acc.opening_stock += toNumber(item.opening_stock, 0);
    acc.sold_qty += toNumber(item.sold_qty, 0);
    acc.restored_qty += toNumber(item.restored_qty, 0);
    acc.manual_add_qty += toNumber(item.manual_add_qty, 0);
    acc.manual_deduct_qty += toNumber(item.manual_deduct_qty, 0);
    acc.closing_stock += toNumber(item.closing_stock, 0);
    return acc;
  }, { products: 0, opening_stock: 0, sold_qty: 0, restored_qty: 0, manual_add_qty: 0, manual_deduct_qty: 0, closing_stock: 0 });

  return { date: startDate, rows, totals };
}

async function getSupplierAnalytics({ start, end, supplier = '', storeId = '' } = {}) {
  const dateStart = start ? startOfDay(start) : startOfDay(new Date(new Date().setDate(new Date().getDate() - 29)));
  const dateEnd = end ? endOfDay(end) : endOfDay(new Date());
  const query = { createdAt: { $gte: dateStart, $lte: dateEnd } };
  if (storeId) query.store_id = storeId;
  if (supplier?.trim()) query.supplier_name = { $regex: supplier.trim(), $options: 'i' };

  const receipts = await StockReceipt.find(query).sort({ createdAt: -1 }).lean();
  const bySupplier = new Map();
  const byDay = new Map();

  for (const item of receipts) {
    const supplierName = item.supplier_name || 'Unknown Supplier';
    const dateKey = new Date(item.createdAt).toISOString().slice(0, 10);
    const qty = toNumber(item.quantity, 0);
    const unitCost = toNumber(item.unit_cost, 0);
    const lineCost = qty * unitCost;

    if (!bySupplier.has(supplierName)) {
      bySupplier.set(supplierName, { supplier_name: supplierName, entries: 0, total_quantity: 0, total_cost: 0, avg_unit_cost: 0, invoices: new Set(), last_purchase_at: null });
    }
    const supplierRow = bySupplier.get(supplierName);
    supplierRow.entries += 1;
    supplierRow.total_quantity += qty;
    supplierRow.total_cost += lineCost;
    if (item.invoice_number) supplierRow.invoices.add(item.invoice_number);
    if (!supplierRow.last_purchase_at || new Date(item.createdAt) > new Date(supplierRow.last_purchase_at)) supplierRow.last_purchase_at = item.createdAt;

    if (!byDay.has(dateKey)) byDay.set(dateKey, { date: dateKey, entries: 0, total_quantity: 0, total_cost: 0 });
    const dayRow = byDay.get(dateKey);
    dayRow.entries += 1;
    dayRow.total_quantity += qty;
    dayRow.total_cost += lineCost;
  }

  const suppliers = Array.from(bySupplier.values()).map((item) => ({
    ...item,
    avg_unit_cost: item.total_quantity ? Number((item.total_cost / item.total_quantity).toFixed(2)) : 0,
    invoice_count: item.invoices.size
  })).sort((a, b) => b.total_cost - a.total_cost);

  const daily = Array.from(byDay.values()).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const totals = suppliers.reduce((acc, item) => {
    acc.suppliers += 1;
    acc.total_quantity += toNumber(item.total_quantity, 0);
    acc.total_cost += toNumber(item.total_cost, 0);
    acc.entries += toNumber(item.entries, 0);
    return acc;
  }, { suppliers: 0, total_quantity: 0, total_cost: 0, entries: 0 });

  return { start: dateStart, end: dateEnd, suppliers, daily, totals };
}

router.post('/merge', async (req, res, next) => {
  try {
    const inventoryIds = Array.from(new Set((req.body.inventory_ids || req.body.inventoryIds || [])
      .map((value) => String(value || '').trim())
      .filter(Boolean)));

    if (inventoryIds.length < 2) {
      return res.status(400).json({ message: 'Select at least 2 matching products to merge.' });
    }

    const items = await CentralInventory.find({ _id: { $in: inventoryIds } })
      .populate('store_id', 'name code')
      .lean();

    if (items.length < 2) {
      return res.status(400).json({ message: 'At least 2 valid inventory rows are required.' });
    }

    await InventoryMergeGroup.updateMany(
      { inventory_ids: { $in: inventoryIds } },
      { $pull: { inventory_ids: { $in: inventoryIds } } }
    );
    await InventoryMergeGroup.deleteMany({ $expr: { $lt: [{ $size: '$inventory_ids' }, 2] } });

    const primary = items.find((item) => item.image_url) || items[0];
    const title = String(req.body.title || primary.display_title || primary.product_name || primary.seller_sku || 'Merged Product').trim();
    const imageUrl = String(req.body.image_url || primary.image_url || '').trim();
    const openingStock = Math.max(0, Math.floor(toNumber(req.body.stock ?? req.body.actual_stock, toNumber(primary.stock, 0))));
    const lowStockLimit = Math.max(0, Math.floor(toNumber(req.body.low_stock_limit, toNumber(primary.low_stock_limit, 5))));
    const masterSku = String(req.body.master_sku || buildMasterSku(title, primary.seller_sku)).trim();

    const group = await InventoryMergeGroup.create({
      title,
      image_url: imageUrl,
      master_sku: masterSku,
      stock: openingStock,
      reserved_stock: 0,
      low_stock_limit: lowStockLimit,
      inventory_ids: items.map((item) => item._id),
      created_by: String(req.body.created_by || 'admin').trim()
    });

    const donor = items.find((item) => (toNumber(item.cost_price, 0) > 0 || toNumber(item.purchase_price, 0) > 0)) || items[0];
    const cost = Math.max(0, toNumber(req.body.purchase_price ?? req.body.cost_price, donor?.cost_price || donor?.purchase_price || 0));
    const selling = Math.max(0, toNumber(req.body.selling_price, donor?.selling_price || 0));
    const margin = selling > 0 ? Number((((selling - cost) / selling) * 100).toFixed(2)) : 0;

    if (cost > 0 || selling > 0) {
      await CentralInventory.updateMany(
        { _id: { $in: items.map((item) => item._id) } },
        { $set: { purchase_price: cost, cost_price: cost, selling_price: selling, profit_margin: margin } }
      );
      for (const item of items) {
        if (item.seller_sku && cost > 0) {
          await syncFinanceCostForSku(item.seller_sku, cost, item.product_name || item.display_title || title);
        }
      }
    }

    const populated = await InventoryMergeGroup.findById(group._id)
      .populate({ path: 'inventory_ids', populate: { path: 'store_id', select: 'name code' } })
      .lean();

    res.json({
      success: true,
      message: 'Selected SKUs merged successfully.',
      group: populated,
      inventory: makeMergedInventoryRow(populated, populated.inventory_ids || [])
    });
  } catch (error) { next(error); }
});

router.delete('/merge/:id', async (req, res, next) => {
  try {
    const deleted = await InventoryMergeGroup.findByIdAndDelete(req.params.id);
    if (!deleted) return res.status(404).json({ message: 'Merge group not found.' });
    res.json({ success: true, message: 'Merged SKU group removed.' });
  } catch (error) { next(error); }
});

router.get('/', async (req, res, next) => {
  try {
    const rows = await getInventoryRows({ search: req.query.search, storeId: req.query.store_id || '', lowStockOnly: ['1', 'true', 'yes'].includes(String(req.query.low_stock).toLowerCase()) });
    res.json(rows);
  } catch (error) { next(error); }
});

router.get('/summary', async (req, res, next) => {
  try {
    const [inventoryRows, recentRestocks, pendingAdjustments] = await Promise.all([
      getInventoryRows({ search: req.query.search, storeId: req.query.store_id || '' }),
      getRecentRestocks(10, req.query.store_id || ''),
      StockAdjustmentRequest.countDocuments(req.query.store_id ? { status: 'pending', store_id: req.query.store_id } : { status: 'pending' })
    ]);

    const summary = inventoryRows.reduce((acc, item) => {
      acc.total_products += 1;
      acc.total_stock += toNumber(item.stock, 0);
      acc.total_reserved_stock += toNumber(item.reserved_stock, 0);
      acc.total_available_stock += toNumber(item.available_stock, 0);
      if (toNumber(item.stock, 0) <= toNumber(item.low_stock_limit, 0)) acc.low_stock_products += 1;
      if (toNumber(item.stock, 0) <= 0) acc.zero_stock_products += 1;
      return acc;
    }, { total_products: 0, total_stock: 0, total_reserved_stock: 0, total_available_stock: 0, low_stock_products: 0, zero_stock_products: 0 });

    res.json({ ...summary, recent_restock_entries: recentRestocks.length, pending_adjustments: pendingAdjustments });
  } catch (error) { next(error); }
});

router.get('/transactions', async (req, res, next) => {
  try {
    const rows = await getTransactions({ storeId: req.query.store_id || '', sellerSku: req.query.seller_sku || '', limit: req.query.limit || 100 });
    res.json(rows);
  } catch (error) { next(error); }
});

router.get('/daily-report', async (req, res, next) => {
  try {
    const report = await getDailyReport(req.query.date, req.query.search || '', req.query.store_id || '');
    res.json(report);
  } catch (error) { next(error); }
});

router.get('/analytics/purchases', async (req, res, next) => {
  try {
    const analytics = await getSupplierAnalytics({ start: req.query.start, end: req.query.end, supplier: req.query.supplier || '', storeId: req.query.store_id || '' });
    res.json(analytics);
  } catch (error) { next(error); }
});

router.get('/restocks', async (req, res, next) => {
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const rows = await getRecentRestocks(limit, req.query.store_id || '');
    res.json(rows);
  } catch (error) { next(error); }
});

router.post('/restock', async (req, res, next) => {
  try {
    const target = await resolveStockTarget(req.body);
    if (!target) return res.status(400).json({ message: 'inventory_id, master product id, or store_id + seller_sku is required' });

    const qty = Math.max(1, Math.floor(toNumber(req.body.quantity, 0)));
    const unitCost = Math.max(0, toNumber(req.body.unit_cost, 0));
    const result = await updateTargetStock(target, {
      type: 'increase',
      quantity: qty,
      product_name: req.body.product_name,
      low_stock_limit: req.body.low_stock_limit
    });
    if (!result.ok) return res.status(400).json({ message: 'Unable to restock inventory target' });
    const refreshed = result.target || target;

    const receipt = await StockReceipt.create({
      inventory_id: refreshed.stock_doc_id,
      store_id: refreshed.store_id,
      seller_sku: refreshed.seller_sku,
      product_name: refreshed.product_name,
      quantity: qty,
      unit_cost: unitCost,
      supplier_name: String(req.body.supplier_name || '').trim(),
      invoice_number: String(req.body.invoice_number || '').trim(),
      warehouse_note: String(req.body.warehouse_note || '').trim(),
      note: String(req.body.note || '').trim(),
      receipt_type: req.body.receipt_type || 'purchase',
      created_by: String(req.body.created_by || 'admin').trim()
    });

    await InventoryTransaction.create({
      store_id: refreshed.store_id,
      inventory_id: refreshed.stock_doc_id,
      seller_sku: refreshed.seller_sku,
      master_sku: refreshed.master_sku,
      product_name: refreshed.product_name,
      transaction_type: 'manual_add',
      quantity: qty,
      stock_before: result.stock_before,
      stock_after: result.stock_after,
      note: String(req.body.note || 'Manual restock').trim()
    });

    if (unitCost > 0) {
      let linkedItemIds = [];
      let linkedSkus = [];

      if (refreshed.kind === 'merge' && Array.isArray(refreshed.linked_items)) {
        for (const item of refreshed.linked_items) {
          if (item._id) linkedItemIds.push(item._id);
          if (item.seller_sku) linkedSkus.push(item.seller_sku);
        }
      } else if (refreshed.stock_doc_id) {
        linkedItemIds.push(refreshed.stock_doc_id);
        if (refreshed.seller_sku) linkedSkus.push(refreshed.seller_sku);

        const group = await InventoryMergeGroup.findOne({ inventory_ids: refreshed.stock_doc_id }).populate('inventory_ids');
        if (group && Array.isArray(group.inventory_ids)) {
          for (const mItem of group.inventory_ids) {
            if (mItem._id) linkedItemIds.push(mItem._id);
            if (mItem.seller_sku) linkedSkus.push(mItem.seller_sku);
          }
        }
      }

      linkedItemIds = Array.from(new Set(linkedItemIds.map(String)));
      linkedSkus = Array.from(new Set(linkedSkus.map((s) => String(s).trim()).filter(Boolean)));

      if (linkedItemIds.length > 0) {
        const invItems = await CentralInventory.find({ _id: { $in: linkedItemIds } });
        for (const inv of invItems) {
          inv.purchase_price = unitCost;
          inv.cost_price = unitCost;
          if (inv.selling_price > 0) {
            inv.profit_margin = Number((((inv.selling_price - unitCost) / inv.selling_price) * 100).toFixed(2));
          }
          await inv.save();
        }
      }

      for (const sSku of linkedSkus) {
        await CentralInventory.updateMany(
          { seller_sku: { $regex: new RegExp(`^${sSku.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
          { $set: { purchase_price: unitCost, cost_price: unitCost } }
        );
        await syncFinanceCostForSku(sSku, unitCost, refreshed.product_name);
      }
    }

    res.json({ message: 'Stock added and profit recalculated successfully', target: refreshed, receipt });
  } catch (error) { next(error); }
});

router.post('/restock/bulk', async (req, res, next) => {
  try {
    const raw = String(req.body.rows || '').trim();
    if (!raw) return res.status(400).json({ message: 'rows text is required' });

    const lines = raw.split('\n').map((item) => item.trim()).filter(Boolean);
    const results = [];
    const errors = [];

    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      const [storeCode, sellerSku, qtyRaw, costRaw = '0', supplierName = '', invoiceNumber = '', note = '', productName = ''] = line.split(',').map((item) => item.trim());
      try {
        const store = await Store.findOne({ code: storeCode });
        if (!store) throw new Error(`Store not found for code ${storeCode}`);
        const target = await resolveStockTarget({ store_id: store._id, seller_sku: sellerSku, product_name: productName || sellerSku });
        if (!target) throw new Error(`Inventory target not found for ${storeCode}:${sellerSku}`);
        const qty = Math.max(1, Math.floor(toNumber(qtyRaw, 0)));
        const unitCost = Math.max(0, toNumber(costRaw, 0));
        const result = await updateTargetStock(target, { type: 'increase', quantity: qty, product_name: productName });
        if (!result.ok) throw new Error('Unable to update inventory target');
        const refreshed = result.target || target;
        await StockReceipt.create({ inventory_id: refreshed.stock_doc_id, store_id: refreshed.store_id, seller_sku: refreshed.seller_sku, product_name: refreshed.product_name, quantity: qty, unit_cost: unitCost, supplier_name: supplierName, invoice_number: invoiceNumber, note, receipt_type: 'purchase', created_by: req.body.created_by || 'admin' });
        await InventoryTransaction.create({ store_id: refreshed.store_id, inventory_id: refreshed.stock_doc_id, seller_sku: refreshed.seller_sku, master_sku: refreshed.master_sku, product_name: refreshed.product_name, transaction_type: 'manual_add', quantity: qty, stock_before: result.stock_before, stock_after: result.stock_after, note: note || 'Bulk restock' });
        if (unitCost > 0) {
          let linkedItemIds = [];
          let linkedSkus = [];

          if (refreshed.kind === 'merge' && Array.isArray(refreshed.linked_items)) {
            for (const item of refreshed.linked_items) {
              if (item._id) linkedItemIds.push(item._id);
              if (item.seller_sku) linkedSkus.push(item.seller_sku);
            }
          } else if (refreshed.stock_doc_id) {
            linkedItemIds.push(refreshed.stock_doc_id);
            if (refreshed.seller_sku) linkedSkus.push(refreshed.seller_sku);

            const group = await InventoryMergeGroup.findOne({ inventory_ids: refreshed.stock_doc_id }).populate('inventory_ids');
            if (group && Array.isArray(group.inventory_ids)) {
              for (const mItem of group.inventory_ids) {
                if (mItem._id) linkedItemIds.push(mItem._id);
                if (mItem.seller_sku) linkedSkus.push(mItem.seller_sku);
              }
            }
          }

          linkedItemIds = Array.from(new Set(linkedItemIds.map(String)));
          linkedSkus = Array.from(new Set(linkedSkus.map((s) => String(s).trim()).filter(Boolean)));

          if (linkedItemIds.length > 0) {
            const invItems = await CentralInventory.find({ _id: { $in: linkedItemIds } });
            for (const inv of invItems) {
              inv.purchase_price = unitCost;
              inv.cost_price = unitCost;
              if (inv.selling_price > 0) {
                inv.profit_margin = Number((((inv.selling_price - unitCost) / inv.selling_price) * 100).toFixed(2));
              }
              await inv.save();
            }
          }

          for (const sSku of linkedSkus) {
            await CentralInventory.updateMany(
              { seller_sku: { $regex: new RegExp(`^${sSku.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
              { $set: { purchase_price: unitCost, cost_price: unitCost } }
            );
            await syncFinanceCostForSku(sSku, unitCost, refreshed.product_name);
          }
        }
        results.push({ line: index + 1, store_code: storeCode, seller_sku: refreshed.seller_sku, master_sku: refreshed.master_sku, product_name: refreshed.product_name, quantity: qty, stock_after: result.stock_after, merged: refreshed.kind === 'merge' });
      } catch (error) {
        errors.push({ line: index + 1, value: line, message: error.message || 'Bulk restock failed' });
      }
    }

    res.json({ message: 'Bulk restock processed', processed: results.length, failed: errors.length, results, errors });
  } catch (error) { next(error); }
});

router.post('/adjust', async (req, res, next) => {
  try {
    const target = await resolveStockTarget(req.body);
    if (!target) return res.status(400).json({ message: 'inventory_id, master product id, or store_id + seller_sku is required' });
    const qty = Math.max(1, Math.floor(toNumber(req.body.quantity, 0)));
    const type = String(req.body.type || req.body.adjustment_type || '').trim().toLowerCase();
    if (!['increase', 'decrease'].includes(type)) return res.status(400).json({ message: 'type must be increase or decrease' });

    const result = await updateTargetStock(target, { type, quantity: qty });
    if (!result.ok) return res.status(400).json({ message: 'Insufficient internal central inventory' });
    const refreshed = result.target || target;

    const txType = type === 'increase' ? 'manual_add' : 'manual_deduct';
    const transaction = await InventoryTransaction.create({
      store_id: refreshed.store_id,
      inventory_id: refreshed.stock_doc_id,
      seller_sku: refreshed.seller_sku,
      master_sku: refreshed.master_sku,
      product_name: refreshed.product_name,
      transaction_type: txType,
      quantity: qty,
      stock_before: result.stock_before,
      stock_after: result.stock_after,
      note: String(req.body.note || '').trim()
    });

    res.json({ message: 'Inventory adjusted successfully', target: refreshed, transaction });
  } catch (error) { next(error); }
});

router.get('/adjustment-requests', async (req, res, next) => {
  try {
    const status = req.query.status || 'pending';
    const query = status === 'all' ? {} : { status };
    if (req.query.store_id) query.store_id = req.query.store_id;
    const rows = await StockAdjustmentRequest.find(query).populate('store_id', 'name code').sort({ createdAt: -1 }).lean();
    res.json(rows.map((item) => ({
      _id: item._id,
      inventory_id: item.inventory_id,
      store_id: item.store_id?._id || item.store_id,
      store_name: item.store_id?.name || '-',
      master_sku: item.seller_sku,
      seller_sku: item.seller_sku,
      product_name: item.product_name || item.seller_sku,
      current_stock: toNumber(item.stock_after ?? item.stock_before, 0),
      adjustment_type: item.adjustment_type,
      quantity: toNumber(item.quantity, 0),
      reason_code: item.reason_code,
      note: item.note || '',
      requested_by: item.requested_by || 'admin',
      status: item.status,
      stock_before: toNumber(item.stock_before, 0),
      stock_after: item.stock_after === null ? null : toNumber(item.stock_after, 0),
      decision_note: item.decision_note || '',
      approved_by: item.approved_by || '',
      approved_at: item.approved_at,
      createdAt: item.createdAt
    })));
  } catch (error) { next(error); }
});

router.post('/adjustment-requests', async (req, res, next) => {
  try {
    const target = await resolveStockTarget(req.body);
    if (!target) return res.status(400).json({ message: 'inventory_id, master product id, or store_id + seller_sku is required' });
    if (!req.body.adjustment_type || !req.body.quantity) return res.status(400).json({ message: 'adjustment_type and quantity are required' });

    const request = await StockAdjustmentRequest.create({
      inventory_id: target.stock_doc_id,
      store_id: target.store_id,
      seller_sku: target.seller_sku,
      product_name: target.product_name,
      adjustment_type: req.body.adjustment_type,
      quantity: Math.max(1, Math.floor(toNumber(req.body.quantity, 0))),
      reason_code: req.body.reason_code || 'other',
      note: String(req.body.note || '').trim(),
      requested_by: String(req.body.requested_by || 'admin').trim(),
      stock_before: toNumber(target.stock, 0)
    });

    res.json({ message: 'Adjustment request created', request });
  } catch (error) { next(error); }
});

router.post('/adjustment-requests/:id/approve', async (req, res, next) => {
  try {
    const request = await StockAdjustmentRequest.findById(req.params.id);
    if (!request) return res.status(404).json({ message: 'Adjustment request not found' });
    if (request.status !== 'pending') return res.status(400).json({ message: 'Only pending requests can be approved' });
    const target = await resolveStockTarget({ inventory_id: request.inventory_id }, { allowCreate: false });
    if (!target) return res.status(404).json({ message: 'Inventory target not found' });

    const qty = toNumber(request.quantity, 0);
    const result = await updateTargetStock(target, { type: request.adjustment_type, quantity: qty });
    if (!result.ok) return res.status(400).json({ message: 'Insufficient internal central inventory' });
    const refreshed = result.target || target;

    request.status = 'approved';
    request.decision_note = String(req.body.decision_note || '').trim();
    request.approved_by = String(req.body.approved_by || 'admin').trim();
    request.approved_at = new Date();
    request.stock_after = result.stock_after;
    await request.save();

    const transaction = await InventoryTransaction.create({
      store_id: refreshed.store_id,
      inventory_id: refreshed.stock_doc_id,
      seller_sku: refreshed.seller_sku,
      master_sku: refreshed.master_sku,
      product_name: refreshed.product_name,
      adjustment_request_id: request._id,
      transaction_type: 'adjustment_approved',
      quantity: qty,
      stock_before: result.stock_before,
      stock_after: result.stock_after,
      note: request.note || request.reason_code
    });

    res.json({ message: 'Adjustment approved successfully', request, target: refreshed, transaction });
  } catch (error) { next(error); }
});

router.post('/adjustment-requests/:id/reject', async (req, res, next) => {
  try {
    const request = await StockAdjustmentRequest.findById(req.params.id);
    if (!request) return res.status(404).json({ message: 'Adjustment request not found' });
    if (request.status !== 'pending') return res.status(400).json({ message: 'Only pending requests can be rejected' });
    request.status = 'rejected';
    request.decision_note = String(req.body.decision_note || '').trim();
    request.approved_by = String(req.body.approved_by || 'admin').trim();
    request.approved_at = new Date();
    await request.save();
    res.json({ message: 'Adjustment request rejected', request });
  } catch (error) { next(error); }
});

router.get('/export/inventory.csv', async (req, res, next) => {
  try {
    const rows = await getInventoryRows({ search: req.query.search || '', storeId: req.query.store_id || '' });
    const csv = toCsv(rows, [
      { key: 'store_code', label: 'Store Code' },
      { key: 'store_name', label: 'Store Name' },
      { key: 'product_name', label: 'Product Name' },
      { key: 'seller_sku', label: 'Seller SKU' },
      { key: 'stock', label: 'Stock' },
      { key: 'reserved_stock', label: 'Reserved Stock' },
      { key: 'available_stock', label: 'Available Stock' },
      { key: 'low_stock_limit', label: 'Low Stock Limit' }
    ]);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="inventory-report.csv"');
    res.send(csv);
  } catch (error) { next(error); }
});

router.get('/export/restocks.csv', async (req, res, next) => {
  try {
    const rows = await getRecentRestocks(500, req.query.store_id || '');
    const csv = toCsv(rows, [
      { key: 'createdAt', label: 'Created At' },
      { key: 'store_code', label: 'Store Code' },
      { key: 'store_name', label: 'Store Name' },
      { key: 'product_name', label: 'Product Name' },
      { key: 'seller_sku', label: 'Seller SKU' },
      { key: 'receipt_type', label: 'Receipt Type' },
      { key: 'quantity', label: 'Quantity' },
      { key: 'unit_cost', label: 'Unit Cost' },
      { key: 'total_cost', label: 'Total Cost' },
      { key: 'supplier_name', label: 'Supplier' },
      { key: 'invoice_number', label: 'Invoice Number' },
      { key: 'note', label: 'Note' }
    ]);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="restock-report.csv"');
    res.send(csv);
  } catch (error) { next(error); }
});

router.get('/export/purchase-analytics.csv', async (req, res, next) => {
  try {
    const analytics = await getSupplierAnalytics({ start: req.query.start, end: req.query.end, supplier: req.query.supplier || '', storeId: req.query.store_id || '' });
    const csv = toCsv(analytics.suppliers, [
      { key: 'supplier_name', label: 'Supplier' },
      { key: 'entries', label: 'Entries' },
      { key: 'total_quantity', label: 'Total Quantity' },
      { key: 'total_cost', label: 'Total Cost' },
      { key: 'avg_unit_cost', label: 'Average Unit Cost' },
      { key: 'invoice_count', label: 'Invoice Count' },
      { key: 'last_purchase_at', label: 'Last Purchase At' }
    ]);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="supplier-purchase-analytics.csv"');
    res.send(csv);
  } catch (error) { next(error); }
});

router.put('/:id/alert-settings', async (req, res, next) => {
  try {
    const target = await resolveStockTarget({ inventory_id: req.params.id }, { allowCreate: false });
    if (!target) return res.status(404).json({ message: 'Inventory target not found' });

    const threshold = await setTargetLowStockLimit(target, req.body.low_stock_limit);
    const refreshed = await resolveStockTarget({ inventory_id: target.stock_doc_id }, { allowCreate: false });

    res.json({
      success: true,
      message: 'Low stock threshold updated',
      low_stock_limit: threshold,
      target: refreshed
    });
  } catch (error) { next(error); }
});

router.post('/alert-settings/global', async (req, res, next) => {
  try {
    const threshold = Math.max(0, Math.floor(toNumber(req.body.low_stock_limit, 5)));
    const [inventoryResult, groupResult] = await Promise.all([
      CentralInventory.updateMany({}, { $set: { low_stock_limit: threshold } }),
      InventoryMergeGroup.updateMany({}, { $set: { low_stock_limit: threshold } })
    ]);
    res.json({ success: true, message: 'Global low stock threshold updated', modified: (inventoryResult.modifiedCount || 0) + (groupResult.modifiedCount || 0), low_stock_limit: threshold });
  } catch (error) { next(error); }
});

router.put('/:id/prices', async (req, res, next) => {
  try {
    const { purchase_price, selling_price, cost_price } = req.body;
    let item = await CentralInventory.findById(req.params.id);
    let group = null;
    if (!item) {
      group = await InventoryMergeGroup.findById(req.params.id).populate('inventory_ids');
    } else {
      group = await InventoryMergeGroup.findOne({ inventory_ids: item._id }).populate('inventory_ids');
    }

    if (!item && !group) return res.status(404).json({ message: 'Inventory item or merge group not found' });

    const currentCost = item ? (item.cost_price || item.purchase_price || 0) : (group?.inventory_ids?.[0]?.cost_price || 0);
    const currentSelling = item ? (item.selling_price || 0) : (group?.inventory_ids?.[0]?.selling_price || 0);

    const cost = Math.max(0, toNumber(purchase_price ?? cost_price, currentCost));
    const selling = Math.max(0, toNumber(selling_price, currentSelling));
    const margin = selling > 0 ? Number((((selling - cost) / selling) * 100).toFixed(2)) : 0;

    if (group && Array.isArray(group.inventory_ids) && group.inventory_ids.length > 0) {
      const memberIds = group.inventory_ids.map((i) => i._id || i);
      await CentralInventory.updateMany(
        { _id: { $in: memberIds } },
        { $set: { purchase_price: cost, cost_price: cost, selling_price: selling, profit_margin: margin } }
      );
      const populatedItems = await CentralInventory.find({ _id: { $in: memberIds } }).populate('store_id', 'name code');
      for (const mItem of populatedItems) {
        if (mItem.seller_sku && cost > 0) {
          await syncFinanceCostForSku(mItem.seller_sku, cost, mItem.product_name || mItem.display_title || group.title);
        }
      }
      return res.json({
        success: true,
        message: 'Product price and profit margin updated for merged group successfully',
        item: makeMergedInventoryRow(group, populatedItems)
      });
    }

    item.purchase_price = cost;
    item.cost_price = cost;
    item.selling_price = selling;
    item.profit_margin = margin;
    await item.save();

    if (item.seller_sku) {
      await CentralInventory.updateMany(
        { seller_sku: { $regex: new RegExp(`^${item.seller_sku.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') } },
        { $set: { purchase_price: cost, cost_price: cost, selling_price: selling, profit_margin: margin } }
      );
      if (cost > 0) {
        await syncFinanceCostForSku(item.seller_sku, cost, item.product_name || item.display_title);
      }
    }

    res.json({
      success: true,
      message: 'Product price and profit margin updated successfully',
      item: makeInventoryRow(item)
    });
  } catch (error) { next(error); }
});

router.delete('/:id', async (req, res, next) => {
  try {
    const itemId = req.params.id;
    let item = await CentralInventory.findById(itemId);
    let group = null;

    if (!item) {
      group = await InventoryMergeGroup.findById(itemId);
    }

    const Product = require('../models/Product');
    const ProductSkuMap = require('../models/ProductSkuMap');

    if (group) {
      const linkedIds = group.inventory_ids || [];
      const linkedItems = await CentralInventory.find({ _id: { $in: linkedIds } });
      const skus = linkedItems.map((i) => i.seller_sku).filter(Boolean);
      if (group.master_sku) skus.push(group.master_sku);

      await Promise.all([
        CentralInventory.deleteMany({ _id: { $in: linkedIds } }),
        ...(skus.length > 0 ? [
          CentralInventory.deleteMany({ seller_sku: { $in: skus } }),
          Product.deleteMany({ sku: { $in: skus } }),
          ProductSkuMap.deleteMany({ sku: { $in: skus } })
        ] : []),
        InventoryMergeGroup.findByIdAndDelete(group._id)
      ]);

      return res.json({
        success: true,
        message: `Merged product "${group.title || group.master_sku}" removed completely.`
      });
    }

    if (!item) return res.status(404).json({ message: 'Inventory item not found' });

    await InventoryMergeGroup.updateMany(
      { inventory_ids: item._id },
      { $pull: { inventory_ids: item._id } }
    );

    const sku = item.seller_sku;
    await CentralInventory.findByIdAndDelete(item._id);

    if (sku) {
      const remainingForSku = await CentralInventory.countDocuments({ seller_sku: sku });
      if (remainingForSku === 0) {
        await Promise.all([
          Product.deleteMany({ sku }),
          ProductSkuMap.deleteMany({ sku })
        ]);
      } else {
        await ProductSkuMap.deleteMany({ store_id: item.store_id, sku });
      }
    }

    res.json({
      success: true,
      message: `Product "${item.product_name || item.seller_sku}" removed completely.`
    });
  } catch (error) { next(error); }
});

router.post('/batch-delete', async (req, res, next) => {
  try {
    const { inventory_ids = [] } = req.body;
    const isAll = inventory_ids === 'all' || (Array.isArray(inventory_ids) && inventory_ids.includes('all'));

    const Product = require('../models/Product');
    const ProductSkuMap = require('../models/ProductSkuMap');

    if (isAll) {
      const [invCount, grpCount] = await Promise.all([
        CentralInventory.countDocuments({}),
        InventoryMergeGroup.countDocuments({})
      ]);

      await Promise.all([
        CentralInventory.deleteMany({}),
        InventoryMergeGroup.deleteMany({}),
        ProductSkuMap.deleteMany({}),
        Product.deleteMany({})
      ]);

      return res.json({
        success: true,
        message: 'All inventory products removed completely. Memory and cache cleared.',
        deleted_count: invCount + grpCount
      });
    }

    if (!Array.isArray(inventory_ids) || inventory_ids.length === 0) {
      return res.status(400).json({ message: 'No inventory IDs provided for removal.' });
    }

    const [items, foundGroups] = await Promise.all([
      CentralInventory.find({ _id: { $in: inventory_ids } }),
      InventoryMergeGroup.find({ _id: { $in: inventory_ids } })
    ]);

    const allItemIds = new Set(items.map((i) => String(i._id)));
    const skus = new Set(items.map((i) => i.seller_sku).filter(Boolean));

    for (const group of foundGroups) {
      for (const id of group.inventory_ids || []) {
        allItemIds.add(String(id));
      }
      if (group.master_sku) skus.add(group.master_sku);
    }

    const targetItemIds = Array.from(allItemIds);
    const targetSkus = Array.from(skus);

    await InventoryMergeGroup.updateMany(
      { inventory_ids: { $in: targetItemIds } },
      { $pull: { inventory_ids: { $in: targetItemIds } } }
    );

    if (foundGroups.length > 0) {
      await InventoryMergeGroup.deleteMany({ _id: { $in: foundGroups.map((g) => g._id) } });
    }

    await CentralInventory.deleteMany({
      $or: [
        { _id: { $in: targetItemIds } },
        ...(targetSkus.length > 0 ? [{ seller_sku: { $in: targetSkus } }] : [])
      ]
    });

    if (targetSkus.length > 0) {
      await Promise.all([
        Product.deleteMany({ sku: { $in: targetSkus } }),
        ProductSkuMap.deleteMany({ sku: { $in: targetSkus } })
      ]);
    }

    res.json({
      success: true,
      message: `${targetItemIds.length || 0} product(s) removed completely.`,
      deleted_count: targetItemIds.length || 0
    });
  } catch (error) { next(error); }
});

router.use((error, req, res, next) => {
  const status = error.status || 500;
  res.status(status).json({ message: error.message || 'Central inventory request failed', error: error.message || 'Unknown error' });
});

module.exports = router;
