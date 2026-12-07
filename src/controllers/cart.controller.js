import { pool } from '../config/db.js';
import { PricingService } from '../services/pricing.service.js';

export class CartController {
  static async getOrCreateCart(userId) {
    const [rows] = await pool.query('SELECT id FROM carts WHERE user_id = ?', [userId]);
    if (rows.length > 0) {
      return rows[0].id;
    }
    const cartId = `crt-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    await pool.query('INSERT INTO carts (id, user_id) VALUES (?, ?)', [cartId, userId]);
    return cartId;
  }

  static async getCart(req, res, next) {
    try {
      const userId = req.user.id;
      const cartId = await CartController.getOrCreateCart(userId);

      const [items] = await pool.query(`
        SELECT ci.id AS item_id, ci.product_id, ci.variant_id, ci.quantity,
               p.name AS product_name, p.price AS product_price, p.stock AS product_stock, p.reserved_stock AS product_reserved,
               v.name AS variant_name, v.price AS variant_price, v.stock AS variant_stock, v.reserved_stock AS variant_reserved
        FROM cart_items ci
        JOIN products p ON ci.product_id = p.id
        LEFT JOIN product_variants v ON ci.variant_id = v.id
        WHERE ci.cart_id = ?
        ORDER BY ci.created_at ASC
      `, [cartId]);

      // Bundle deals live in their own table; the cart shows them as one line.
      const [dealRows] = await pool.query(`
        SELECT cdi.id AS item_id, cdi.deal_id, cdi.quantity, d.title AS deal_title, d.deal_price,
               (d.is_active = TRUE
                 AND (d.starts_at IS NULL OR d.starts_at <= NOW())
                 AND (d.ends_at IS NULL OR d.ends_at >= NOW())) AS deal_live
        FROM cart_deal_items cdi
        JOIN deals d ON d.id = cdi.deal_id
        WHERE cdi.cart_id = ?
        ORDER BY cdi.created_at ASC
      `, [cartId]);

      const dealComponents = new Map();
      const dealComponentCounts = new Map();
      if (dealRows.length > 0) {
        const dealIds = dealRows.map(row => row.deal_id);
        const placeholders = dealIds.map(() => '?').join(', ');
        const [countRows] = await pool.query(
          `SELECT deal_id, COUNT(*) AS total FROM deal_items WHERE deal_id IN (${placeholders}) GROUP BY deal_id`,
          dealIds
        );
        for (const row of countRows) {
          dealComponentCounts.set(row.deal_id, Number(row.total));
        }
        const [componentRows] = await pool.query(`
          SELECT di.deal_id, di.product_id, di.quantity, p.name, p.price, p.stock, p.reserved_stock
          FROM deal_items di
          JOIN products p ON p.id = di.product_id AND p.archived_at IS NULL
          WHERE di.deal_id IN (${placeholders})
          ORDER BY di.id ASC
        `, dealIds);
        for (const row of componentRows) {
          if (!dealComponents.has(row.deal_id)) dealComponents.set(row.deal_id, []);
          dealComponents.get(row.deal_id).push(row);
        }
      }

      // Calculate authoritative breakdown if items exist
      let breakdown = {
        subtotal: 0,
        discountAmount: 0,
        shippingFee: 0,
        total: 0,
        advancePaymentDue: 0,
        codRemainingDue: 0,
        freeShippingEligible: false
      };

      if (items.length > 0 || dealRows.length > 0) {
        try {
          breakdown = await PricingService.calculateOrderTotals(
            [
              ...items.map(i => ({ productId: i.product_id, variantId: i.variant_id, quantity: i.quantity })),
              ...dealRows.map(d => ({ dealId: d.deal_id, quantity: d.quantity }))
            ],
            { couponCode: req.query.couponCode || null, deliverySpeed: req.query.deliverySpeed || 'standard' }
          );
        } catch (e) {}
      }

      const formattedItems = items.map(i => {
        const unitPrice = parseFloat(i.variant_price || i.product_price);
        const physical = parseInt(i.variant_stock ?? i.product_stock, 10) || 0;
        const reserved = parseInt(i.variant_reserved ?? i.product_reserved, 10) || 0;
        const availableStock = Math.max(0, physical - reserved);

        return {
          id: i.item_id,
          productId: i.product_id,
          productName: i.product_name,
          variantId: i.variant_id || undefined,
          variantName: i.variant_name || undefined,
          unitPrice,
          quantity: i.quantity,
          lineTotal: Math.round(unitPrice * i.quantity * 100) / 100,
          availableStock,
          isAvailable: availableStock >= i.quantity
        };
      });

      const formattedDealItems = dealRows.map(d => {
        const components = dealComponents.get(d.deal_id) || [];
        const dealComplete = components.length > 0 && components.length === (dealComponentCounts.get(d.deal_id) || 0);
        const unitPrice = parseFloat(d.deal_price);
        const regularTotal = Math.round(components.reduce((sum, c) => sum + parseFloat(c.price) * c.quantity, 0) * 100) / 100;
        const availableBundles = components.length
          ? Math.min(...components.map(c => Math.floor(Math.max(0, c.stock - c.reserved_stock) / c.quantity)))
          : 0;
        return {
          id: `deal-${d.item_id}`,
          isDeal: true,
          dealId: d.deal_id,
          productId: components[0]?.product_id,
          productName: d.deal_title,
          unitPrice,
          regularTotal,
          quantity: d.quantity,
          lineTotal: Math.round(unitPrice * d.quantity * 100) / 100,
          availableStock: Math.max(0, availableBundles),
          isAvailable: Boolean(d.deal_live) && dealComplete && availableBundles >= d.quantity,
          products: components.map(c => ({ productId: c.product_id, name: c.name, quantity: c.quantity }))
        };
      });

      const allItems = [...formattedItems, ...formattedDealItems];

      res.json({
        success: true,
        cartId,
        items: allItems,
        itemCount: allItems.reduce((sum, it) => sum + it.quantity, 0),
        pricing: breakdown
      });
    } catch (err) {
      next(err);
    }
  }

  static async addItem(req, res, next) {
    try {
      const userId = req.user.id;
      const { productId, variantId = null, quantity = 1 } = req.body || {};

      if (!productId) {
        return res.status(400).json({ success: false, message: 'productId is required.' });
      }

      const qty = parseInt(quantity, 10);
      if (isNaN(qty) || qty <= 0) {
        return res.status(400).json({ success: false, message: 'Quantity must be a positive integer.' });
      }

      // Check stock availability
      if (variantId) {
        const [vRows] = await pool.query('SELECT stock, reserved_stock FROM product_variants WHERE id = ? AND product_id = ?', [variantId, productId]);
        if (vRows.length === 0) return res.status(404).json({ success: false, message: 'Variant not found.' });
        const avail = vRows[0].stock - vRows[0].reserved_stock;
        if (avail < qty) return res.status(400).json({ success: false, message: `Insufficient stock. Only ${avail} available.` });
      } else {
        const [pRows] = await pool.query('SELECT stock, reserved_stock FROM products WHERE id = ?', [productId]);
        if (pRows.length === 0) return res.status(404).json({ success: false, message: 'Product not found.' });
        const avail = pRows[0].stock - pRows[0].reserved_stock;
        if (avail < qty) return res.status(400).json({ success: false, message: `Insufficient stock. Only ${avail} available.` });
      }

      const cartId = await CartController.getOrCreateCart(userId);

      // Upsert cart item
      await pool.query(`
        INSERT INTO cart_items (cart_id, product_id, variant_id, quantity)
        VALUES (?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)
      `, [cartId, productId, variantId || null, qty]);

      res.status(201).json({ success: true, message: 'Item added to shopping bag.' });
    } catch (err) {
      next(err);
    }
  }

  static async addDeal(req, res, next) {
    try {
      const userId = req.user.id;
      const { dealId, quantity = 1 } = req.body || {};
      if (!dealId) {
        return res.status(400).json({ success: false, message: 'dealId is required.' });
      }
      const qty = parseInt(quantity, 10);
      if (isNaN(qty) || qty <= 0) {
        return res.status(400).json({ success: false, message: 'Quantity must be a positive integer.' });
      }

      const [dealRows] = await pool.query(`
        SELECT id, title FROM deals
        WHERE id = ? AND is_active = TRUE
          AND (starts_at IS NULL OR starts_at <= NOW())
          AND (ends_at IS NULL OR ends_at >= NOW())
      `, [dealId]);
      if (!dealRows.length) {
        return res.status(404).json({ success: false, message: 'This deal is no longer available.' });
      }

      const [components] = await pool.query(
        'SELECT product_id, quantity FROM deal_items WHERE deal_id = ?',
        [dealId]
      );
      if (!components.length) {
        return res.status(400).json({ success: false, message: 'This deal has no products to add.' });
      }

      for (const component of components) {
        const [rows] = await pool.query(
          'SELECT name, stock, reserved_stock FROM products WHERE id = ? AND archived_at IS NULL',
          [component.product_id]
        );
        if (!rows.length) {
          return res.status(400).json({ success: false, message: 'A product in this deal is no longer available.' });
        }
        const availableBundles = Math.floor(Math.max(0, rows[0].stock - rows[0].reserved_stock) / component.quantity);
        if (availableBundles < qty) {
          return res.status(400).json({
            success: false,
            message: `Insufficient stock for "${rows[0].name}". Only ${Math.max(0, availableBundles)} deal bundle(s) available.`
          });
        }
      }

      const cartId = await CartController.getOrCreateCart(userId);
      await pool.query(`
        INSERT INTO cart_deal_items (cart_id, deal_id, quantity)
        VALUES (?, ?, ?)
        ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)
      `, [cartId, dealId, qty]);

      res.status(201).json({ success: true, message: 'Deal added to shopping bag.' });
    } catch (err) {
      next(err);
    }
  }

  static async updateQuantity(req, res, next) {
    try {
      const userId = req.user.id;
      const { id } = req.params;
      const { quantity } = req.body;
      const qty = parseInt(quantity, 10);

      const cartId = await CartController.getOrCreateCart(userId);

      // Bundle deal lines use the "deal-<row id>" prefix from getCart.
      if (String(id).startsWith('deal-')) {
        const dealItemId = parseInt(String(id).slice(5), 10);
        const [rows] = await pool.query(
          'SELECT id, deal_id FROM cart_deal_items WHERE id = ? AND cart_id = ?',
          [dealItemId, cartId]
        );
        if (!rows.length) {
          return res.status(404).json({ success: false, message: 'Cart item not found.' });
        }
        if (qty <= 0) {
          await pool.query('DELETE FROM cart_deal_items WHERE id = ? AND cart_id = ?', [dealItemId, cartId]);
          return res.json({ success: true, message: 'Deal removed from shopping bag.' });
        }
        const [components] = await pool.query(
          `SELECT di.product_id, di.quantity, p.name, p.stock, p.reserved_stock
           FROM deal_items di JOIN products p ON p.id = di.product_id WHERE di.deal_id = ?`,
          [rows[0].deal_id]
        );
        for (const component of components) {
          const availableBundles = Math.floor(
            Math.max(0, component.stock - component.reserved_stock) / component.quantity
          );
          if (availableBundles < qty) {
            return res.status(400).json({
              success: false,
              message: `Insufficient stock for "${component.name}". Only ${Math.max(0, availableBundles)} deal bundle(s) available.`
            });
          }
        }
        await pool.query('UPDATE cart_deal_items SET quantity = ? WHERE id = ? AND cart_id = ?', [qty, dealItemId, cartId]);
        return res.json({ success: true, message: 'Cart quantity updated.' });
      }

      if (qty <= 0) {
        await pool.query('DELETE FROM cart_items WHERE id = ? AND cart_id = ?', [id, cartId]);
        return res.json({ success: true, message: 'Item removed from shopping bag.' });
      }

      // Verify available stock
      const [itemRows] = await pool.query('SELECT product_id, variant_id FROM cart_items WHERE id = ? AND cart_id = ?', [id, cartId]);
      if (itemRows.length === 0) {
        return res.status(404).json({ success: false, message: 'Cart item not found.' });
      }

      const { product_id, variant_id } = itemRows[0];
      if (variant_id) {
        const [vRows] = await pool.query('SELECT stock, reserved_stock FROM product_variants WHERE id = ?', [variant_id]);
        const avail = vRows[0]?.stock - vRows[0]?.reserved_stock;
        if (avail < qty) return res.status(400).json({ success: false, message: `Insufficient stock. Only ${avail} available.` });
      } else {
        const [pRows] = await pool.query('SELECT stock, reserved_stock FROM products WHERE id = ?', [product_id]);
        const avail = pRows[0]?.stock - pRows[0]?.reserved_stock;
        if (avail < qty) return res.status(400).json({ success: false, message: `Insufficient stock. Only ${avail} available.` });
      }

      await pool.query('UPDATE cart_items SET quantity = ? WHERE id = ? AND cart_id = ?', [qty, id, cartId]);
      res.json({ success: true, message: 'Cart quantity updated.' });
    } catch (err) {
      next(err);
    }
  }

  static async removeItem(req, res, next) {
    try {
      const userId = req.user.id;
      const { id } = req.params;
      const cartId = await CartController.getOrCreateCart(userId);

      if (String(id).startsWith('deal-')) {
        const dealItemId = parseInt(String(id).slice(5), 10);
        await pool.query('DELETE FROM cart_deal_items WHERE id = ? AND cart_id = ?', [dealItemId, cartId]);
        return res.json({ success: true, message: 'Deal removed from shopping bag.' });
      }

      await pool.query('DELETE FROM cart_items WHERE id = ? AND cart_id = ?', [id, cartId]);
      res.json({ success: true, message: 'Item removed from shopping bag.' });
    } catch (err) {
      next(err);
    }
  }

  static async clearCart(req, res, next) {
    try {
      const userId = req.user.id;
      const cartId = await CartController.getOrCreateCart(userId);

      await pool.query('DELETE FROM cart_items WHERE cart_id = ?', [cartId]);
      await pool.query('DELETE FROM cart_deal_items WHERE cart_id = ?', [cartId]);
      res.json({ success: true, message: 'Shopping bag cleared.' });
    } catch (err) {
      next(err);
    }
  }
}
