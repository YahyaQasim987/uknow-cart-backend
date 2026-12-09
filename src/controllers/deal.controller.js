import crypto from 'node:crypto';
import { pool } from '../config/db.js';

const round2 = value => Math.round((Number(value) || 0) * 100) / 100;
const MAX_DEAL_PRODUCTS = 20;
const MIN_DEAL_PRODUCTS = 2;

// Storefront surfaces a deal can be published to, mirroring the ad placement model.
const DEAL_PLACEMENTS = ['home_deals', 'home_in_feed', 'shop_in_feed', 'search_in_feed'];
const DEFAULT_DEAL_PLACEMENTS = ['home_deals', 'home_in_feed'];

function normalizePlacements(raw) {
  if (!Array.isArray(raw)) return [...DEFAULT_DEAL_PLACEMENTS];
  const unique = [...new Set(
    raw.map(value => (typeof value === 'string' ? value.trim() : '')).filter(value => DEAL_PLACEMENTS.includes(value))
  )];
  return unique.length ? unique : [...DEFAULT_DEAL_PLACEMENTS];
}

function readPlacements(row) {
  if (Array.isArray(row.placements)) return normalizePlacements(row.placements);
  if (typeof row.placements === 'string') {
    try {
      return normalizePlacements(JSON.parse(row.placements));
    } catch {
      return [...DEFAULT_DEAL_PLACEMENTS];
    }
  }
  return [...DEFAULT_DEAL_PLACEMENTS];
}

function normalizePriority(value) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) return 50;
  return Math.min(100, Math.max(1, parsed));
}

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  error.isOperational = true;
  return error;
}

function normalizeDate(value, fieldLabel) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw badRequest(`${fieldLabel} must be a valid date.`);
  }
  return parsed;
}

function normalizeItems(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length < MIN_DEAL_PRODUCTS) {
    throw badRequest(`A deal needs at least ${MIN_DEAL_PRODUCTS} products.`);
  }
  if (rawItems.length > MAX_DEAL_PRODUCTS) {
    throw badRequest(`A deal can contain at most ${MAX_DEAL_PRODUCTS} products.`);
  }
  const seen = new Set();
  const items = [];
  for (const raw of rawItems) {
    const productId = typeof raw?.productId === 'string' ? raw.productId.trim() : '';
    if (!productId) throw badRequest('Every deal product needs a productId.');
    if (seen.has(productId)) throw badRequest(`Product "${productId}" is listed twice in this deal.`);
    seen.add(productId);
    const quantity = raw?.quantity === undefined || raw?.quantity === null || raw?.quantity === ''
      ? 1
      : parseInt(raw.quantity, 10);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
      throw badRequest('Deal product quantity must be a whole number between 1 and 50.');
    }
    items.push({ productId, quantity });
  }
  return items;
}

function serializeProduct(row) {
  return {
    id: row.product_id,
    name: row.name,
    price: round2(row.price),
    originalPrice: row.original_price === null || row.original_price === undefined ? null : round2(row.original_price),
    image: row.image_url || row.banner_image || null,
    stock: Math.max(0, Number(row.stock || 0) - Number(row.reserved_stock || 0)),
    quantity: Number(row.quantity || 1),
    sku: row.sku || null,
    category: row.category_id || null
  };
}

/**
 * Build the storefront/admin deal payload: products plus the money the customer saves.
 */
function serializeDeal(row, productRows) {
  const products = productRows.map(serializeProduct);
  const regularTotal = round2(products.reduce((sum, product) => sum + product.price * product.quantity, 0));
  const dealPrice = round2(row.deal_price);
  const savings = round2(Math.max(0, regularTotal - dealPrice));
  return {
    id: row.id,
    title: row.title,
    description: row.description || '',
    badge: row.badge || null,
    imageUrl: row.image_url || products.find(product => product.image)?.image || null,
    dealPrice,
    regularTotal,
    savings,
    savingsPercent: regularTotal > 0 ? Math.round((savings / regularTotal) * 100) : 0,
    placements: readPlacements(row),
    priority: Number(row.priority ?? 50),
    isActive: Boolean(row.is_active),
    startsAt: row.starts_at || null,
    endsAt: row.ends_at || null,
    itemCount: products.reduce((sum, product) => sum + product.quantity, 0),
    products,
    createdAt: row.created_at || null,
    updatedAt: row.updated_at || null
  };
}

async function loadProductsForDeals(dealIds, executor = pool) {
  if (!dealIds.length) return new Map();
  const placeholders = dealIds.map(() => '?').join(', ');
  const [rows] = await executor.query(`
    SELECT di.deal_id, di.product_id, di.quantity, p.name, p.price, p.original_price, p.stock, p.reserved_stock,
           p.category_id, p.sku, p.banner_image,
           (SELECT pi.image_url FROM product_images pi WHERE pi.product_id = p.id ORDER BY pi.display_order ASC, pi.id ASC LIMIT 1) AS image_url
    FROM deal_items di
    JOIN products p ON p.id = di.product_id AND p.archived_at IS NULL
    WHERE di.deal_id IN (${placeholders})
    ORDER BY di.created_at ASC, di.id ASC
  `, dealIds);
  const grouped = new Map();
  for (const row of rows) {
    if (!grouped.has(row.deal_id)) grouped.set(row.deal_id, []);
    grouped.get(row.deal_id).push(row);
  }
  return grouped;
}

async function assertProductsExist(items, executor = pool) {
  const ids = items.map(item => item.productId);
  const placeholders = ids.map(() => '?').join(', ');
  const [rows] = await executor.query(
    `SELECT id, price FROM products WHERE id IN (${placeholders}) AND archived_at IS NULL`,
    ids
  );
  const found = new Map(rows.map(row => [row.id, round2(row.price)]));
  const missing = ids.filter(id => !found.has(id));
  if (missing.length) {
    throw badRequest(`These products are not available: ${missing.join(', ')}.`);
  }
  return items.map(item => ({ ...item, price: found.get(item.productId) }));
}

function validateDealPayload(body, items) {
  const title = typeof body?.title === 'string' ? body.title.trim() : '';
  if (title.length < 3 || title.length > 200) {
    throw badRequest('Deal title must be between 3 and 200 characters.');
  }
  const dealPrice = Number(body?.dealPrice ?? body?.price);
  if (!Number.isFinite(dealPrice) || dealPrice <= 0) {
    throw badRequest('Deal price must be a positive amount.');
  }
  const regularTotal = round2(items.reduce((sum, item) => sum + item.price * item.quantity, 0));
  if (dealPrice >= regularTotal) {
    throw badRequest(`Deal price (Rs. ${dealPrice}) must be lower than the regular total (Rs. ${regularTotal}).`);
  }
  const startsAt = normalizeDate(body?.startsAt, 'Deal start date');
  const endsAt = normalizeDate(body?.endsAt, 'Deal end date');
  if (startsAt && endsAt && endsAt <= startsAt) {
    throw badRequest('Deal end date must be after the start date.');
  }
  const description = typeof body?.description === 'string' ? body.description.trim().slice(0, 500) : '';
  const badge = typeof body?.badge === 'string' ? body.badge.trim().slice(0, 50) : '';
  const imageUrl = typeof body?.imageUrl === 'string' ? body.imageUrl.trim().slice(0, 500) : '';
  return {
    title,
    description: description || null,
    dealPrice: round2(dealPrice),
    regularTotal,
    badge: badge || null,
    imageUrl: imageUrl || null,
    placements: normalizePlacements(body?.placements),
    priority: normalizePriority(body?.priority),
    startsAt,
    endsAt,
    isActive: body?.isActive === undefined ? true : Boolean(body.isActive)
  };
}

export class DealController {
  /** Storefront: only live deals inside their schedule window. */
  static async listPublic(req, res, next) {
    try {
      const [rows] = await pool.query(`
        SELECT * FROM deals
        WHERE is_active = TRUE
          AND (starts_at IS NULL OR starts_at <= NOW())
          AND (ends_at IS NULL OR ends_at >= NOW())
        ORDER BY created_at DESC
      `);
      const productsByDeal = await loadProductsForDeals(rows.map(row => row.id));
      // A deal is only sellable while every product in it is still live; a paused
      // display price would otherwise be charged for fewer products at checkout.
      const [componentCounts] = await pool.query(
        'SELECT deal_id, COUNT(*) AS total FROM deal_items GROUP BY deal_id'
      );
      const totalComponents = new Map(componentCounts.map(row => [row.deal_id, Number(row.total)]));
      const requestedPlacement = typeof req.query?.placement === 'string' ? req.query.placement.trim() : '';
      const deals = rows
        .map(row => serializeDeal(row, productsByDeal.get(row.id) || []))
        .filter(deal => deal.products.length >= MIN_DEAL_PRODUCTS
          && deal.products.length === (totalComponents.get(deal.id) || 0))
        .filter(deal => !requestedPlacement || deal.placements.includes(requestedPlacement))
        .sort((a, b) => b.priority - a.priority);
      res.json({ success: true, deals });
    } catch (error) {
      next(error);
    }
  }

  /** Admin: every deal, including drafts and expired ones. */
  static async listAdmin(req, res, next) {
    try {
      const [rows] = await pool.query('SELECT * FROM deals ORDER BY created_at DESC');
      const productsByDeal = await loadProductsForDeals(rows.map(row => row.id));
      const deals = rows.map(row => serializeDeal(row, productsByDeal.get(row.id) || []));
      res.json({ success: true, deals });
    } catch (error) {
      next(error);
    }
  }

  static async create(req, res, next) {
    const connection = await pool.getConnection();
    try {
      const items = normalizeItems(req.body?.items);
      const validated = await assertProductsExist(items, connection);
      const payload = validateDealPayload(req.body, validated);
      const adminId = req.user?.id && req.user?.role === 'admin' ? req.user.id : null;
      const dealId = `deal-${crypto.randomUUID()}`;

      await connection.beginTransaction();
      try {
        await connection.query(`
          INSERT INTO deals (id, title, description, deal_price, badge, image_url, placements, priority, is_active, starts_at, ends_at, created_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          dealId, payload.title, payload.description, payload.dealPrice, payload.badge,
          payload.imageUrl, JSON.stringify(payload.placements), payload.priority,
          payload.isActive, payload.startsAt, payload.endsAt, adminId
        ]);
        for (const item of validated) {
          await connection.query(
            'INSERT INTO deal_items (deal_id, product_id, quantity) VALUES (?, ?, ?)',
            [dealId, item.productId, item.quantity]
          );
        }
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      }

      res.status(201).json({
        success: true,
        message: `Deal "${payload.title}" created.`,
        dealId,
        regularTotal: payload.regularTotal,
        savings: round2(payload.regularTotal - payload.dealPrice)
      });
    } catch (error) {
      next(error);
    } finally {
      connection.release();
    }
  }

  static async update(req, res, next) {
    const { id } = req.params;
    const connection = await pool.getConnection();
    try {
      const [existing] = await connection.query('SELECT id FROM deals WHERE id = ?', [id]);
      if (!existing.length) {
        return res.status(404).json({ success: false, message: `Deal "${id}" was not found.` });
      }
      const items = normalizeItems(req.body?.items);
      const validated = await assertProductsExist(items, connection);
      const payload = validateDealPayload(req.body, validated);

      await connection.beginTransaction();
      try {
        await connection.query(`
          UPDATE deals
          SET title = ?, description = ?, deal_price = ?, badge = ?, image_url = ?,
              placements = ?, priority = ?, is_active = ?, starts_at = ?, ends_at = ?
          WHERE id = ?
        `, [
          payload.title, payload.description, payload.dealPrice, payload.badge, payload.imageUrl,
          JSON.stringify(payload.placements), payload.priority,
          payload.isActive, payload.startsAt, payload.endsAt, id
        ]);
        await connection.query('DELETE FROM deal_items WHERE deal_id = ?', [id]);
        for (const item of validated) {
          await connection.query(
            'INSERT INTO deal_items (deal_id, product_id, quantity) VALUES (?, ?, ?)',
            [id, item.productId, item.quantity]
          );
        }
        await connection.commit();
      } catch (error) {
        await connection.rollback();
        throw error;
      }

      res.json({ success: true, message: `Deal "${payload.title}" updated.` });
    } catch (error) {
      next(error);
    } finally {
      connection.release();
    }
  }

  static async setStatus(req, res, next) {
    try {
      const { id } = req.params;
      const isActive = Boolean(req.body?.isActive);
      const [result] = await pool.query('UPDATE deals SET is_active = ? WHERE id = ?', [isActive, id]);
      if (!result.affectedRows) {
        return res.status(404).json({ success: false, message: `Deal "${id}" was not found.` });
      }
      res.json({ success: true, message: `Deal ${isActive ? 'activated' : 'paused'}.` });
    } catch (error) {
      next(error);
    }
  }

  static async remove(req, res, next) {
    try {
      const { id } = req.params;
      const [result] = await pool.query('DELETE FROM deals WHERE id = ?', [id]);
      if (!result.affectedRows) {
        return res.status(404).json({ success: false, message: `Deal "${id}" was not found.` });
      }
      res.json({ success: true, message: 'Deal deleted.' });
    } catch (error) {
      next(error);
    }
  }
}
