// controllers/orderController.js
import admin from 'firebase-admin';
import { Order } from '../models/order.js';
import { getFirestoreDB } from '../../util/firebase.js';
import { getIstReportRangeTimestamps } from '../../util/istDateBoundaries.js';
import {getQueueProcessor} from '../../pushnotifications/notificationqueueprovider.js';
import {
  addDeliveredOrderItemsToOutletProducts,
  applyDeliveredOrderQuantityCorrection,
} from '../../util/outletProductsStock.js';
import {
  recastOutletClosingBalancesNow,
  toIstDateKeyFromValue,
  getTodayIstDateStr,
} from '../services/closingBalanceRecalc.js';
import { getOrderLedgerAmount } from '../../util/orderLedgerAmount.js';
import { resolveOrderLineDiscount } from '../../util/orderLineDiscount.js';
import { belongsToTenant, validateTenantId, denyUnlessTenant, canonicalizeTenantId } from '../../util/tenantMiddleware.js';
import { isMissingIndexError, readPage, warnMissingIndex } from '../../util/tenantPage.js';
import { nextTenantCounter } from '../../util/tenantCounter.js';
import { deleteMirroredOrders, mirrorFirestoreOrder } from '../services/orderMongoMirror.js';

function formatAuditQty(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return String(value ?? '');
  return String(Math.round(amount * 1000) / 1000);
}

function auditItemLabel(item) {
  return String(item?.name || item?.productId || 'Item').trim() || 'Item';
}

function clipAuditDetail(text) {
  const value = String(text || '').trim();
  return value.length > 2000 ? `${value.slice(0, 1997)}...` : value;
}

function nextOrderAudit(existing, entry) {
  const audit = Array.isArray(existing) ? existing.slice(-99) : [];
  audit.push(entry);
  return audit;
}

function orderAuditEntry(actor, action, detail) {
  return {
    action,
    at: admin.firestore.Timestamp.now(),
    userId: actor?.userId || '',
    name: actor?.name || 'Admin',
    detail: clipAuditDetail(detail),
  };
}

function auditText(value) {
  const text = String(value ?? '').trim();
  return text || '—';
}

function formatAuditDate(value) {
  if (!value) return '—';
  const date = typeof value.toDate === 'function' ? value.toDate() : new Date(value);
  if (Number.isNaN(date.getTime())) return auditText(value);
  return date.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function changedLine(label, from, to) {
  const left = auditText(from);
  const right = auditText(to);
  if (left === right) return '';
  return `${label}: ${left} → ${right}.`;
}

function itemChangeLines(previousItems, nextItems) {
  const previous = new Map((previousItems || []).map((item) => [item.productId, item]));
  const next = new Map((nextItems || []).map((item) => [item.productId, item]));
  const lines = [];
  for (const [, before] of previous) {
    const after = next.get(before.productId);
    const name = auditItemLabel(before);
    if (!after) {
      lines.push(`${name} removed. Previous quantity was ${formatAuditQty(before.quantity)}.`);
      continue;
    }
    const qty = changedLine(`${name} quantity`, formatAuditQty(before.quantity), formatAuditQty(after.quantity));
    if (qty) lines.push(qty);
    const price = changedLine(`${name} price`, formatAuditQty(before.price), formatAuditQty(after.price));
    if (price) lines.push(price);
    const gst = changedLine(`${name} GST`, formatAuditQty(before.gst || 0), formatAuditQty(after.gst || 0));
    if (gst) lines.push(gst);
    const discount = changedLine(
      `${name} discount`,
      `${formatAuditQty(before.discountPercentage || 0)}%`,
      `${formatAuditQty(after.discountPercentage || 0)}%`,
    );
    if (discount) lines.push(discount);
    const hsn = changedLine(`${name} HSN`, before.hsn_sac_code, after.hsn_sac_code);
    if (hsn) lines.push(hsn);
  }
  for (const [, after] of next) {
    if (!previous.has(after.productId)) {
      lines.push(`${auditItemLabel(after)} added. Quantity ${formatAuditQty(after.quantity)}.`);
    }
  }
  return lines;
}

function quantityChangeLines(previousItems, nextItems) {
  return itemChangeLines(previousItems, nextItems);
}

function createdOrderDetail(items) {
  const parts = (items || []).map((item) => `${auditItemLabel(item)} ${formatAuditQty(item.quantity)}`);
  return parts.length ? `Created. ${parts.join(', ')}.` : 'Created.';
}

async function orderActor(db, req) {
  const userId = String(req.headers['x-user-id'] || '').trim();
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(userId)) {
    return { userId: '', name: 'Admin' };
  }
  try {
    let doc = await db.collection('users').doc(userId).get();
    if (!doc.exists) {
      const snap = await db.collection('users').where('userId', '==', userId).limit(1).get();
      doc = snap.empty ? null : snap.docs[0];
    }
    if (!doc || !doc.exists) return { userId, name: userId };
    const data = doc.data() || {};
    return {
      userId: doc.id,
      name: String(data.name || data.phoneNumber || userId).slice(0, 80),
    };
  } catch (err) {
    console.error('Order audit user lookup failed:', err.message);
    return { userId, name: userId };
  }
}

const ensureOrderTenant = async (db, req, res, orderId) => {
  const orderRef = db.collection('orders').doc(orderId);
  const orderDoc = await orderRef.get();
  if (!orderDoc.exists) {
    res.status(404).json({ error: 'Order not found' });
    return null;
  }
  if (denyUnlessTenant(res, orderDoc.data().tenantId, req.tenantId, 'Order not found')) {
    return null;
  }
  return orderRef;
};

// Helper function to generate the next sequential order ID
const getNextOrderId = async (db, tenantId) => {
  const { globalCount } = await nextTenantCounter(db, 'orders', tenantId);
  return `ORD-${globalCount.toString().padStart(8, '0')}`;
};

// HSN/SAC code mapping — keep in sync with iOrder FirestoreService.hsnCodeMapping
const HSN_CODE_BY_ICON = {
  milk: '0401',
  sweet: '17049090',
  ghee: '04059020',
  sweet_box: '21069099',
  namkeen: '19041090',
  bhaji: '17049090',
};

const getHsnCodeFromIcon = (icon) => {
  if (!icon || typeof icon !== 'string') {
    return '--';
  }
  return HSN_CODE_BY_ICON[icon.toLowerCase()] ?? '--';
};

// Helper function to build a plain order data object from the request
const buildOrderData = async (req, res) => {
  const db = getFirestoreDB();
  const { outletId, items, deliveryAddress, vehicleNumber, invoiceDate, appVersion, remarks } = req.body; // items: [{ productId, quantity, discountPercentage }]

  if (!outletId || !items || !Array.isArray(items) || items.length === 0) {
    res.status(400).json({ error: 'Invalid request body: outletId and items array are required.' });
    return null;
  }

  // Fetch outlet data
  const outletRef = db.collection('outlets').doc(outletId);
  const outletDoc = await outletRef.get();
  if (!outletDoc.exists) {
    res.status(400).json({ error: `Outlet with id ${outletId} not found` });
    return null;
  }
  const outlet = outletDoc.data();
  if (!belongsToTenant(outlet.tenantId, req.tenantId)) {
    res.status(404).json({ error: 'Outlet not found' });
    return null;
  }

  // Process items and calculate totals
  const processedItems = [];
  let totalAmount = 0;

  for (const itemData of items) {
    const productRef = db.collection('products').doc(itemData.productId);
    const productDoc = await productRef.get();

    if (!productDoc.exists) {
      res.status(400).json({ error: `Product with id ${itemData.productId} not found` });
      return null;
    }

    const product = productDoc.data();
    const quantity = itemData.quantity || 0;
    const price = product.price || 0;
    const { discountPercentage, discountAmount } = resolveOrderLineDiscount({
      requestedPercentage: itemData.discountPercentage,
      icon: product.icon,
      outletDiscounts: outlet.discounts,
      price,
      quantity,
    });
    const itemSubtotal = price * quantity;

    processedItems.push({
      productId: productDoc.id,
      prodid: product.productId || productDoc.id, // Fallback to doc ID
      name: product.name,
      description: product.type,
      price: price,
      quantity: quantity,
      icon: product.icon,
      gst: product.gst || 0,
      discountPercentage: discountPercentage,
      discountAmount: discountAmount,
      hsn_sac_code: itemData.hsn_sac_code || product.hsn_sac_code || getHsnCodeFromIcon(product.icon),
      type: product.type || itemData.type || 'Non-Returnable',
    });

    totalAmount += (itemSubtotal - discountAmount);
  }

  // Construct the final order object that matches the Firestore schema
  const orderData = {
    outletId: outletId,
    outlet: outlet.name,
    items: processedItems,
    item_count: processedItems.length,
    'total amount': totalAmount,
    paidAmount: 0.0,
    pendingAmount: totalAmount,
    totalPaymentAmount: totalAmount,
    status: 'pending',
    paymentStatus: 'pending',
    'payment status': 'pending',
    'delivery address': deliveryAddress || outlet.address || '',
    vehicleNumber: vehicleNumber ? vehicleNumber.trim() : '',
    invoiceDate: invoiceDate ? admin.firestore.Timestamp.fromDate(new Date(invoiceDate)) : null,
    utensilsUsed: [],
    paymentId: '',
    appVersion: appVersion || '2.0.7',
    remarks: remarks != null ? String(remarks) : '',
  };

  return orderData;
};

// Create a new order
export const createOrder = async (req, res) => {
  try {
    const db = getFirestoreDB();
    if (!validateTenantId(req, res)) return;

    let orderData = await buildOrderData(req, res);
    if (!orderData) {
      return; // Error response was already sent
    }

    // Generate a new unique order ID and use it as the document ID (matches mobile app)
    const parentOrderId = await getNextOrderId(db, req.tenantId);
    orderData['parent orderId'] = parentOrderId;
    orderData.tenantId = req.tenantId;
    const actor = await orderActor(db, req);
    orderData.audit = [orderAuditEntry(actor, 'created', createdOrderDetail(orderData.items))];
    
    // Add server timestamps
    orderData['Created at'] = admin.firestore.FieldValue.serverTimestamp();
    orderData['updatedAt'] = admin.firestore.FieldValue.serverTimestamp();

    const orderRef = db.collection('orders').doc(parentOrderId);
    await orderRef.set(orderData);
    const orderDoc = await orderRef.get();

    if (!orderDoc.exists) {
      throw new Error('Failed to retrieve newly created order');
    }

    await mirrorFirestoreOrder(orderDoc.id, orderDoc.data());

    // Update outlet_payments collection to add order amount
    const orderTotalAmount = orderData['total amount'] || 0;
    if (orderTotalAmount > 0) {
      try {
        const outletPaymentRef = db.collection('outlet_payments').doc(orderData.outletId);
        const outletPaymentDoc = await outletPaymentRef.get();
        
        if (outletPaymentDoc.exists) {
          const outletPaymentData = outletPaymentDoc.data();
          const currentTotalAmount = outletPaymentData.totalAmount || 0;
          const currentPaidAmount = outletPaymentData.paidAmount || 0;
          const currentOrderTotalAmount = outletPaymentData.orderTotalAmount || 0;
          
          // Add order amount to totalAmount and orderTotalAmount
          const newTotalAmount = currentTotalAmount + orderTotalAmount;
          const newOrderTotalAmount = currentOrderTotalAmount + orderTotalAmount;
          // Recalculate pendingAmount as totalAmount - paidAmount
          const newPendingAmount = Math.max(0, newTotalAmount - currentPaidAmount);
          
          await outletPaymentRef.update({
            totalAmount: newTotalAmount,
            orderTotalAmount: newOrderTotalAmount,
            pendingAmount: newPendingAmount,
            lastUpdated: admin.firestore.FieldValue.serverTimestamp()
          });
        } else {
          // Create new outlet_payments document if it doesn't exist
          const outletRef = db.collection('outlets').doc(orderData.outletId);
          const outletDoc = await outletRef.get();
          const outletName = outletDoc.exists ? outletDoc.data().name : orderData.outlet || '';
          
          await outletPaymentRef.set({
            outletId: orderData.outletId,
            outletName: outletName,
            totalAmount: orderTotalAmount,
            orderTotalAmount: orderTotalAmount,
            paidAmount: 0,
            pendingAmount: orderTotalAmount,
            paymentStatus: 'pending',
            requestStatus: 'none',
            paymentId: '',
            openingBalance: 0,
            orderPendingAmount: orderTotalAmount,
            tenantId: req.tenantId,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            lastUpdated: admin.firestore.FieldValue.serverTimestamp()
          }, { merge: true });
        }
        
        console.log(`Updated outlet_payments for outlet ${orderData.outletId} with order amount: ${orderTotalAmount}`);
      } catch (paymentError) {
        console.error('Error updating outlet_payments when creating order:', paymentError);
        // Don't fail order creation if outlet_payments update fails
      }
    }

    // Same as old Flutter submitOrder: reduce product availableQuantity.
    // Optional for existing clients: they keep working if this step fails.
    try {
      const stockBatch = db.batch();
      for (const item of orderData.items || []) {
        const productId = item.productId;
        const quantity = Number(item.quantity) || 0;
        if (!productId || quantity === 0) continue;
        stockBatch.update(db.collection('products').doc(productId), {
          availableQuantity: admin.firestore.FieldValue.increment(-quantity),
        });
      }
      await stockBatch.commit();
    } catch (stockError) {
      console.error('Error updating availableQuantity when creating order:', stockError);
    }
    
    res.status(201).json({ id: orderRef.id, ...orderDoc.data() });

  } catch (error) {
    console.error('Error creating order:', error);
    res.status(500).json({ error: 'Failed to create order' });
  }
};

// Get an order by ID
export const getOrder = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const orderId = req.params.id;
    const orderRef = db.collection('orders').doc(orderId);
    const orderDoc = await orderRef.get();

    if (!orderDoc.exists) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (denyUnlessTenant(res, orderDoc.data().tenantId, req.tenantId, 'Order not found')) {
      return;
    }

    // UPDATED: Return plain data instead of a class instance
    res.status(200).json({ id: orderDoc.id, ...orderDoc.data() });

  } catch (error) {
    console.error('Error getting order:', error);
    res.status(500).json({ error: 'Failed to get order' });
  }
};

// Get all sub-orders for a given parent order
export const getSubOrders = async (req, res) => {
    try {
        const db = getFirestoreDB();
        const orderId = req.params.id;
        const parentDoc = await db.collection('orders').doc(orderId).get();
        if (!parentDoc.exists) {
            return res.status(404).json({ error: 'Order not found' });
        }
        if (denyUnlessTenant(res, parentDoc.data().tenantId, req.tenantId, 'Order not found')) {
            return;
        }
        const ordersRef = db.collection('orders').where('parentOrder', '==', orderId);
        
        const snapshot = await ordersRef.get();
        if (snapshot.empty) {
            return res.status(200).json({ count: 0, subOrders: [] });
        }

        // UPDATED: Return plain data instead of a class instance
        const orders = snapshot.docs
          .filter((doc) => belongsToTenant(doc.data().tenantId, req.tenantId))
          .map(doc => ({ id: doc.id, ...doc.data() }));
        res.status(200).json({ count: orders.length, subOrders: orders });

    } catch (error) {
        console.error('Error getting sub orders:', error);
        res.status(500).json({ error: 'Failed to get sub orders' });
    }
}

// Update an order's status (PATCH)
export const patchOrder = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const orderId = req.params.id;
    const { status: newStatus, vehicleNumber, invoiceDate, narration } = req.body;

    if (!newStatus && !vehicleNumber && !invoiceDate && narration === undefined) {
      return res.status(400).json({ error: 'Status, vehicleNumber, invoiceDate, or narration is required to update the order' });
    }

    const orderRef = db.collection('orders').doc(orderId);
    
    // Get order data before transaction to check current status for cancellation handling
    const orderDocBefore = await orderRef.get();
    if (!orderDocBefore.exists) {
      return res.status(404).json({ error: `Order ${orderId} not found.` });
    }
    const orderDataBefore = orderDocBefore.data();
    if (denyUnlessTenant(res, orderDataBefore.tenantId, req.tenantId, 'Order not found')) {
      return;
    }
    const currentStatus = orderDataBefore.status || 'pending';
    const orderTotalAmountBefore = orderDataBefore['total amount'] || 0;
    const actor = await orderActor(db, req);
    let mirrorData = null;

    await db.runTransaction(async (transaction) => {
      const orderDoc = await transaction.get(orderRef);
      if (!orderDoc.exists) {
        throw new Error(`Order ${orderId} not found.`);
      }

      const orderData = orderDoc.data();

      // Prepare update data
      const updateData = {
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };

      // Handle status update if provided
      if (newStatus) {
        const allowedTransitions = {
          pending: ['accepted', 'cancelled'],
          accepted: ['processing', 'pending'],
          processing: ['dispatched', 'accepted'],
          dispatched: ['delivered', 'processing'],
          delivered: [],
          cancelled: [],
        };

        const validNextStatuses = allowedTransitions[currentStatus] || [];

        if (!validNextStatuses.includes(newStatus)) {
          // Logging the invalid attempt can be done here without stopping the transaction
          console.warn(`Invalid status transition attempt on order ${orderId} from "${currentStatus}" to "${newStatus}".`);
          throw new Error(`Invalid status transition from "${currentStatus}" to "${newStatus}". Allowed: ${validNextStatuses.join(', ')}`);
        }

        const statusChangeTimestamp = admin.firestore.Timestamp.now();
        const historyEntry = {
          from: currentStatus,
          to: newStatus,
          changedAt: statusChangeTimestamp, // Use Firestore Timestamp
        };

        const updatedHistory = Array.isArray(orderData.statusHistory)
          ? [...orderData.statusHistory, historyEntry]
          : [historyEntry];

        updateData.status = newStatus;
        updateData.statusHistory = updatedHistory;
        
        // If status is changing to 'delivered', set deliveredDate
        if (newStatus === 'delivered') {
          updateData.deliveredDate = statusChangeTimestamp;
        }
      }

      // Handle vehicleNumber update if provided
      if (vehicleNumber !== undefined) {
        updateData.vehicleNumber = vehicleNumber.trim();
      }

      // Handle invoiceDate update if provided
      if (invoiceDate !== undefined) {
        // Convert ISO string to Firestore Timestamp
        updateData.invoiceDate = admin.firestore.Timestamp.fromDate(new Date(invoiceDate));
      }

      // Handle narration update if provided (optional field)
      if (narration !== undefined) {
        updateData.narration = narration;
      }

      const auditLines = [];
      if (newStatus && newStatus !== (orderData.status || 'pending')) {
        auditLines.push(`Status: ${orderData.status || 'pending'} → ${newStatus}.`);
      }
      if (vehicleNumber !== undefined) {
        const line = changedLine('Vehicle number', orderData.vehicleNumber, vehicleNumber.trim());
        if (line) auditLines.push(line);
      }
      if (invoiceDate !== undefined) {
        const line = changedLine('Invoice date', formatAuditDate(orderData.invoiceDate), formatAuditDate(invoiceDate));
        if (line) auditLines.push(line);
      }
      if (narration !== undefined) {
        const line = changedLine('Narration', orderData.narration, narration);
        if (line) auditLines.push(line);
      }
      if (auditLines.length) {
        updateData.audit = nextOrderAudit(orderData.audit, orderAuditEntry(actor, 'updated', auditLines.join('\n')));
      }

      transaction.update(orderRef, updateData);
      mirrorData = { ...orderData, ...updateData };

      // Send notification only if status was updated
      if (newStatus) {
        getQueueProcessor().enqueue({
          messageType: 'orderStatusUpdate',
          messageBody: {
            orderId,
            status: newStatus,
            outletId: orderData.outletId,
            vehicleNumber: vehicleNumber || orderData.vehicleNumber,
          },
        });
      }
    });

    // Handle order cancellation - subtract order amount from outlet_payments
    if (newStatus === 'cancelled' && currentStatus !== 'cancelled') {
      try {
        if (orderTotalAmountBefore > 0) {
          const outletPaymentRef = db.collection('outlet_payments').doc(orderDataBefore.outletId);
          const outletPaymentDoc = await outletPaymentRef.get();
          
          if (outletPaymentDoc.exists) {
            const outletPaymentData = outletPaymentDoc.data();
            const currentTotalAmount = outletPaymentData.totalAmount || 0;
            const currentPaidAmount = outletPaymentData.paidAmount || 0;
            const currentOrderTotalAmount = outletPaymentData.orderTotalAmount || 0;
            
            // Subtract order amount from totalAmount and orderTotalAmount
            const newTotalAmount = Math.max(0, currentTotalAmount - orderTotalAmountBefore);
            const newOrderTotalAmount = Math.max(0, currentOrderTotalAmount - orderTotalAmountBefore);
            // Recalculate pendingAmount as totalAmount - paidAmount
            const newPendingAmount = Math.max(0, newTotalAmount - currentPaidAmount);
            
            await outletPaymentRef.update({
              totalAmount: newTotalAmount,
              orderTotalAmount: newOrderTotalAmount,
              pendingAmount: newPendingAmount,
              lastUpdated: admin.firestore.FieldValue.serverTimestamp()
            });
            
            console.log(`Updated outlet_payments for outlet ${orderDataBefore.outletId}: subtracted cancelled order amount ${orderTotalAmountBefore}`);
          }
        }
      } catch (paymentError) {
        console.error('Error updating outlet_payments when cancelling order:', paymentError);
        // Don't fail order update if outlet_payments update fails
      }
    }

    if (newStatus === 'delivered' && currentStatus !== 'delivered') {
      try {
        await addDeliveredOrderItemsToOutletProducts(
          orderDataBefore.outletId,
          orderDataBefore.items || [],
          orderDataBefore.tenantId,
        );
        await orderRef.update({
          mongoDeliverySyncAt: admin.firestore.FieldValue.serverTimestamp(),
          mongoDeliverySyncStatus: 'synced'
        });
        if (mirrorData) {
          mirrorData = {
            ...mirrorData,
            mongoDeliverySyncAt: admin.firestore.FieldValue.serverTimestamp(),
            mongoDeliverySyncStatus: 'synced',
          };
        }
      } catch (mongoSyncError) {
        console.error(
          `Order ${orderId} delivered but failed to sync Products stock:`,
          mongoSyncError
        );
      }

      await recastOutletClosingBalancesNow(
        db,
        orderDataBefore.outletId,
        getTodayIstDateStr(),
      );
    }

    if (mirrorData) {
      await mirrorFirestoreOrder(orderId, mirrorData);
    }

    res.status(200).json({ 
      message: 'Order updated successfully',
      ...(newStatus && { status: newStatus }),
      ...(vehicleNumber !== undefined && { vehicleNumber: vehicleNumber.trim() }),
      ...(invoiceDate !== undefined && { invoiceDate: invoiceDate }),
      ...(narration !== undefined && { narration: narration })
    });

  } catch (error) {
    console.error('Error updating order:', error);
    if (error.message.includes('not found') || error.message.includes('Invalid status transition')) {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: 'Failed to update order' });
  }
};

// Replace an entire order (PUT)
export const putOrder = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const orderId = req.params.id;
    let orderData = await buildOrderData(req, res);
    
    if (!orderData) {
      return; // Error response already sent
    }

    const existingOrder = await db.collection('orders').doc(orderId).get();
    if (!existingOrder.exists) {
      return res.status(404).json({ error: 'Order not found' });
    }
    if (denyUnlessTenant(res, existingOrder.data().tenantId, req.tenantId, 'Order not found')) {
      return;
    }
    orderData.tenantId = req.tenantId;
    const previous = existingOrder.data();
    const quantityLines = [
      ...itemChangeLines(previous.items, orderData.items),
      changedLine('Outlet', previous.outlet, orderData.outlet),
      changedLine('Delivery address', previous['delivery address'], orderData['delivery address']),
      changedLine('Vehicle number', previous.vehicleNumber, orderData.vehicleNumber),
      changedLine('Invoice date', formatAuditDate(previous.invoiceDate), formatAuditDate(orderData.invoiceDate)),
      changedLine('Remarks', previous.remarks, orderData.remarks),
    ].filter(Boolean);
    if (quantityLines.length) {
      const actor = await orderActor(db, req);
      orderData.audit = nextOrderAudit(
        previous.audit,
        orderAuditEntry(actor, 'updated', quantityLines.join('\n')),
      );
    }
    
    orderData.updatedAt = admin.firestore.FieldValue.serverTimestamp();

    const orderRef = db.collection('orders').doc(orderId);
    await orderRef.set(orderData, { merge: true }); // Use set with merge to be safe
    await mirrorFirestoreOrder(orderId, { ...existingOrder.data(), ...orderData });
    
    res.status(200).json({ message: 'Order updated successfully', id: orderId, ...orderData });

  } catch (error) {
    console.error('Error updating order:', error);
    res.status(500).json({ error: 'Failed to update order' });
  }
};

// Add new items to existing order
export const addItemsToOrder = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const orderId = req.params.id;
    const { items } = req.body; // items: [{ productId, quantity, price, name, icon, description, gst, discountAmount, discountPercentage, prodid, hsn_sac_code, type }]

    console.log('Adding items to order:', { orderId, items });

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Invalid request body: items array is required.' });
    }

    if (!(await ensureOrderTenant(db, req, res, orderId))) return;

    // Preload GST from product master for items where payload GST is missing/blank.
    const needsGstProductIds = Array.from(
      new Set(
        items
          .filter((item) => item?.productId && (item.gst === undefined || item.gst === null || String(item.gst).trim() === ''))
          .map((item) => String(item.productId))
      )
    );
    const productGstMap = new Map();
    if (needsGstProductIds.length > 0) {
      const productDocs = await Promise.all(
        needsGstProductIds.map((productId) => db.collection('products').doc(productId).get())
      );
      productDocs.forEach((doc, idx) => {
        const productId = needsGstProductIds[idx];
        const gstVal = doc.exists ? Number(doc.data()?.gst) : NaN;
        productGstMap.set(productId, Number.isFinite(gstVal) ? gstVal : 0);
      });
    }

    const orderRef = db.collection('orders').doc(orderId);
    const actor = await orderActor(db, req);
    
    await db.runTransaction(async (transaction) => {
      // STEP 1: READ ALL DOCUMENTS FIRST
      
      // Check if order exists
      const orderDoc = await transaction.get(orderRef);
      if (!orderDoc.exists) {
        throw new Error(`Order ${orderId} not found.`);
      }

      const orderData = orderDoc.data();
      const currentItems = orderData.items || [];
      const outletRef = orderData.outletId
        ? db.collection('outlets').doc(orderData.outletId)
        : null;
      const outletDoc = outletRef ? await transaction.get(outletRef) : null;
      const outletDiscounts = outletDoc?.exists ? outletDoc.data().discounts : null;
      
      // Create a map of current items for easy lookup
      const currentItemsMap = new Map();
      currentItems.forEach(item => {
        currentItemsMap.set(item.productId, item);
      });

      // STEP 2: PROCESS NEW ITEMS
      const newItems = [];
      let additionalTotalAmount = 0;

      for (const itemData of items) {
        const { productId, quantity, price, name, icon, description, gst, discountPercentage, prodid, hsn_sac_code, type } = itemData;
        
        // Validate required fields
        if (!productId || !quantity || !price || !name) {
          throw new Error(`Invalid item data: productId, quantity, price, and name are required for each item.`);
        }

        if (parseFloat(quantity) <= 0) {
          throw new Error(`Invalid quantity: quantity must be greater than 0 for product ${productId}.`);
        }

        // Check if product already exists in order
        const existingItem = currentItemsMap.get(productId);
        if (existingItem) {
          throw new Error(`Product ${productId} already exists in order. Use update quantities endpoint instead.`);
        }

        // Create new item object
        const hasPayloadGst = gst !== undefined && gst !== null && String(gst).trim() !== '';
        const parsedPayloadGst = Number(gst);
        const resolvedGst = hasPayloadGst && Number.isFinite(parsedPayloadGst)
          ? parsedPayloadGst
          : (productGstMap.get(productId) ?? 0);

        const lineDiscount = resolveOrderLineDiscount({
          requestedPercentage: discountPercentage,
          icon,
          outletDiscounts,
          price,
          quantity,
        });

        const newItem = {
          productId: productId,
          prodid: prodid || productId,
          name: name,
          description: type || description || '',
          price: parseFloat(price),
          quantity: parseFloat(quantity), // Changed from parseInt to parseFloat to support decimal quantities
          icon: icon || '',
          gst: resolvedGst,
          discountPercentage: lineDiscount.discountPercentage,
          discountAmount: lineDiscount.discountAmount,
          hsn_sac_code: hsn_sac_code || '',
        };

        // Calculate item total
        const itemSubtotal = newItem.price * newItem.quantity;
        const itemTotalAfterDiscount = itemSubtotal - newItem.discountAmount;
        additionalTotalAmount += itemTotalAfterDiscount;

        newItems.push(newItem);
      }

      // STEP 3: UPDATE ORDER WITH NEW ITEMS
      const updatedItems = [...currentItems, ...newItems];
      const newTotalAmount = (orderData['total amount'] || 0) + additionalTotalAmount;
      const newPendingAmount = newTotalAmount - (orderData.paidAmount || 0);

      const addedLines = quantityChangeLines(currentItems, updatedItems);
      transaction.update(orderRef, {
        items: updatedItems,
        'total amount': newTotalAmount,
        pendingAmount: newPendingAmount,
        'item_count': updatedItems.length,
        isPartialAccepted: true,
        ...(addedLines.length
          ? { audit: nextOrderAudit(orderData.audit, orderAuditEntry(actor, 'quantity', addedLines.join('\n'))) }
          : {}),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      console.log(`Added ${newItems.length} items to order ${orderId}. New total: ${newTotalAmount}`);
    });

    // Fetch and return the updated order
    const updatedOrderDoc = await orderRef.get();
    const updatedOrderData = updatedOrderDoc.data();
    await mirrorFirestoreOrder(updatedOrderDoc.id, updatedOrderData);
    
    res.status(200).json({ 
      message: 'Items added to order successfully',
      orderId: orderId,
      addedItemsCount: items.length,
      newTotalAmount: updatedOrderData['total amount'],
      newPendingAmount: updatedOrderData.pendingAmount,
      order: updatedOrderData
    });

  } catch (error) {
    console.error('Error adding items to order:', error);
    res.status(500).json({ 
      error: 'Failed to add items to order', 
      details: error.message 
    });
  }
};

// Remove products from order
export const removeProductsFromOrder = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const orderId = req.params.id;
    const { productIds } = req.body; // productIds: ["PROD-00271", "PROD-00267"]

    console.log('Removing products from order:', { orderId, productIds });

    if (!productIds || !Array.isArray(productIds) || productIds.length === 0) {
      return res.status(400).json({ error: 'Invalid request body: productIds array is required.' });
    }

    if (!(await ensureOrderTenant(db, req, res, orderId))) return;

    const orderRef = db.collection('orders').doc(orderId);
    const actor = await orderActor(db, req);
    
    await db.runTransaction(async (transaction) => {
      // Check if order exists
      const orderDoc = await transaction.get(orderRef);
      if (!orderDoc.exists) {
        throw new Error(`Order ${orderId} not found.`);
      }

      const orderData = orderDoc.data();
      const currentItems = orderData.items || [];
      
      // Create a set of productIds to remove for faster lookup
      const productIdsToRemove = new Set(productIds);
      
      // Filter out items that match the productIds to remove
      const removedItems = [];
      const updatedItems = currentItems.filter(item => {
        if (productIdsToRemove.has(item.productId)) {
          removedItems.push(item);
          return false; // Remove this item
        }
        return true; // Keep this item
      });

      // Check if any products were actually removed
      if (removedItems.length === 0) {
        throw new Error(`None of the provided productIds were found in the order.`);
      }

      // Recalculate total amount from remaining items
      let totalAmount = 0;
      updatedItems.forEach(item => {
        const itemSubtotal = item.price * item.quantity;
        const itemTotalAfterDiscount = itemSubtotal - (item.discountAmount || 0);
        totalAmount += itemTotalAfterDiscount;
      });

      const removedLines = quantityChangeLines(currentItems, updatedItems);
      transaction.update(orderRef, {
        items: updatedItems,
        'total amount': totalAmount,
        pendingAmount: totalAmount - (orderData.paidAmount || 0),
        item_count: updatedItems.length,
        isPartialAccepted: true,
        ...(removedLines.length
          ? { audit: nextOrderAudit(orderData.audit, orderAuditEntry(actor, 'quantity', removedLines.join('\n'))) }
          : {}),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      console.log(`Removed ${removedItems.length} products from order ${orderId}. New total: ${totalAmount}`);
    });

    // Fetch and return the updated order
    const updatedOrderDoc = await orderRef.get();
    const updatedOrderData = updatedOrderDoc.data();
    await mirrorFirestoreOrder(updatedOrderDoc.id, updatedOrderData);
    
    res.status(200).json({ 
      message: 'Products removed from order successfully',
      orderId: orderId,
      removedProductsCount: productIds.length,
      newTotalAmount: updatedOrderData['total amount'],
      newPendingAmount: updatedOrderData.pendingAmount,
      order: updatedOrderData
    });

  } catch (error) {
    console.error('Error removing products from order:', error);
    if (error.message.includes('not found') || error.message.includes('Invalid') || error.message.includes('None of the provided')) {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ 
      error: 'Failed to remove products from order', 
      details: error.message 
    });
  }
};

// Get all orders with pagination for Refine framework
function orderMatchesSearch(data, q) {
  const needle = String(q || '').trim().toLowerCase().replace(/^#/, '');
  if (!needle) return true;
  const orderId = String(data['parent orderId'] || data.orderId || '').toLowerCase();
  const outlet = String(data.outlet || data.outletName || '').toLowerCase();
  return orderId.includes(needle) || outlet.includes(needle);
}

export const getAllOrders = async (req, res) => {
  if (!validateTenantId(req, res)) return;

  try {
    const db = getFirestoreDB();
    let { _start = 0, _end = 10, outletId, from, to, q } = req.query;
    _start = parseInt(_start);
    _end = parseInt(_end);
    const limit = Math.max(0, _end - _start);
    const pageSize = limit || 10;
    const tenantId = canonicalizeTenantId(req.tenantId);

    if (tenantId && Number.isFinite(_start) && _start >= 0 && Number.isFinite(_end) && pageSize <= 200) {
      try {
        let indexed = db.collection('orders').where('tenantId', '==', tenantId);
        if (outletId) indexed = indexed.where('outletId', '==', outletId);
        if (from) {
          const fromDate = new Date(from);
          if (!isNaN(fromDate.getTime())) {
            indexed = indexed.where('Created at', '>=', admin.firestore.Timestamp.fromDate(fromDate));
          }
        }
        if (to) {
          const toDate = new Date(to);
          if (!isNaN(toDate.getTime())) {
            indexed = indexed.where('Created at', '<=', admin.firestore.Timestamp.fromDate(toDate));
          }
        }
        if (q && String(q).trim()) {
          const snapshot = await indexed.orderBy('Created at', 'desc').limit(5000).get();
          const matched = snapshot.docs.filter((doc) => orderMatchesSearch(doc.data(), q));
          const pageDocs = matched.slice(_start, _start + pageSize);
          const orders = pageDocs.map((doc) => ({ id: doc.id, ...doc.data() }));
          res.set('X-Total-Count', matched.length.toString());
          res.set('Access-Control-Expose-Headers', 'X-Total-Count');
          res.status(200).json(orders);
          return;
        }
        const page = await readPage(indexed, {
          orderField: 'Created at',
          direction: 'desc',
          start: _start,
          limit: pageSize,
        });
        const orders = page.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
        res.set('X-Total-Count', page.total.toString());
        res.set('Access-Control-Expose-Headers', 'X-Total-Count');
        res.status(200).json(orders);
        return;
      } catch (error) {
        if (!isMissingIndexError(error)) throw error;
        warnMissingIndex('Order list', error);
      }
    }

    let baseQuery = db.collection('orders');

    if (outletId) {
      baseQuery = baseQuery.where('outletId', '==', outletId);
    }

    // Optional date range — website does not send these; existing calls unchanged.
    if (from) {
      const fromDate = new Date(from);
      if (!isNaN(fromDate.getTime())) {
        baseQuery = baseQuery.where(
          'Created at',
          '>=',
          admin.firestore.Timestamp.fromDate(fromDate),
        );
      }
    }
    if (to) {
      const toDate = new Date(to);
      if (!isNaN(toDate.getTime())) {
        baseQuery = baseQuery.where(
          'Created at',
          '<=',
          admin.firestore.Timestamp.fromDate(toDate),
        );
      }
    }

    const totalSnapshot = await baseQuery.get();
    const createdAtMillis = (data) => {
      const created = data['Created at'];
      if (!created) return 0;
      if (typeof created.toMillis === 'function') return created.toMillis();
      if (typeof created._seconds === 'number') return created._seconds * 1000;
      return 0;
    };

    const tenantOrders = totalSnapshot.docs
      .filter((doc) => belongsToTenant(doc.data().tenantId, req.tenantId))
      .filter((doc) => orderMatchesSearch(doc.data(), q))
      .sort((a, b) => createdAtMillis(b.data()) - createdAtMillis(a.data()));

    const totalCount = tenantOrders.length;
    const pageDocs = tenantOrders.slice(_start, _start + (limit || 10));
    const orders = pageDocs.map((doc) => ({
      id: doc.id,
      ...doc.data(),
    }));

    // Set headers that Refine expects
    res.set('X-Total-Count', totalCount.toString());
    res.set('Access-Control-Expose-Headers', 'X-Total-Count');

    res.status(200).json(orders);

  } catch (error) {
    console.error('Error fetching paginated orders:', error);
    res.status(500).json({ error: 'Failed to fetch orders', details: error.message });
  }
};

const DELIVERED_ORDER_EDIT_DAYS = 30;

const daysBetweenYmd = (fromYmd, toYmd) => {
  const from = new Date(`${fromYmd}T12:00:00Z`);
  const to = new Date(`${toYmd}T12:00:00Z`);
  return Math.round((to.getTime() - from.getTime()) / (24 * 60 * 60 * 1000));
};

const canCorrectDeliveredOrder = (orderData) => {
  if (String(orderData?.status || '').toLowerCase() !== 'delivered') return false;
  const deliveredDateKey =
    toIstDateKeyFromValue(orderData.deliveredDate) ||
    toIstDateKeyFromValue(orderData.updatedAt) ||
    toIstDateKeyFromValue(orderData['Created at'] || orderData.createdAt);
  if (!deliveredDateKey) return false;
  const ageDays = daysBetweenYmd(deliveredDateKey, getTodayIstDateStr());
  return ageDays >= 0 && ageDays <= DELIVERED_ORDER_EDIT_DAYS;
};

// Update order quantities
export const updateOrderQuantities = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const orderId = req.params.id;
    const { items } = req.body; // items: [{ productId, quantity, gst?, discountPercentage?, hsn_sac_code? }]

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Invalid request body: items array is required with productId and quantity.' });
    }

    if (!(await ensureOrderTenant(db, req, res, orderId))) return;

    const orderRef = db.collection('orders').doc(orderId);
    const actor = await orderActor(db, req);
    const orderDocBefore = await orderRef.get();
    if (!orderDocBefore.exists) {
      return res.status(404).json({ error: `Order ${orderId} not found.` });
    }
    const orderDataBefore = orderDocBefore.data();
    const orderStatus = String(orderDataBefore.status || '').toLowerCase();
    const isDeliveredCorrection = orderStatus === 'delivered';

    if (orderStatus === 'cancelled' || orderStatus === 'dispatched') {
      return res.status(400).json({
        error: `Cannot edit items for order with status: ${orderDataBefore.status}`,
      });
    }
    if (isDeliveredCorrection && !canCorrectDeliveredOrder(orderDataBefore)) {
      return res.status(400).json({
        error: `Delivered orders can be corrected only within ${DELIVERED_ORDER_EDIT_DAYS} days of delivery.`,
      });
    }
    
    await db.runTransaction(async (transaction) => {
      const orderDoc = await transaction.get(orderRef);
      if (!orderDoc.exists) {
        throw new Error(`Order ${orderId} not found.`);
      }

      const orderData = orderDoc.data();
      const currentItems = orderData.items || [];
      
      // Create a map of current items for easy lookup
      const currentItemsMap = new Map();
      currentItems.forEach(item => {
        currentItemsMap.set(item.productId, item);
      });

      // Update quantities and recalculate totals
      let totalAmount = 0;
      const updatedItems = [];

      for (const updateItem of items) {
        const { productId, quantity, gst, discountPercentage, hsn_sac_code } = updateItem;
        
        if (!productId || quantity === undefined || quantity < 0) {
          throw new Error(`Invalid item data: productId and quantity (>= 0) are required for each item.`);
        }

        const currentItem = currentItemsMap.get(productId);
        if (!currentItem) {
          throw new Error(`Product with id ${productId} not found in order.`);
        }

        // Skip items with quantity 0 (remove them from order)
        if (quantity === 0) {
          console.log(`Removing item ${productId} from order ${orderId} due to zero quantity`);
          continue;
        }

        // Update item fields - use provided values or keep existing ones
        const finalDiscountPercentage = discountPercentage !== undefined ? discountPercentage : currentItem.discountPercentage;
        const hasGstInPayload = gst !== undefined && gst !== null && String(gst).trim() !== '';
        const parsedGst = Number(gst);
        const finalGst = hasGstInPayload && Number.isFinite(parsedGst) ? parsedGst : currentItem.gst;
        const finalHsnSacCode = hsn_sac_code !== undefined ? hsn_sac_code : currentItem.hsn_sac_code;

        // Calculate discount amount
        const discountAmount = (currentItem.price * quantity) * (finalDiscountPercentage / 100);

        // Update quantity and recalculate item totals
        const updatedItem = {
          ...currentItem,
          quantity: quantity,
          gst: finalGst,
          discountPercentage: finalDiscountPercentage,
          hsn_sac_code: finalHsnSacCode,
          discountAmount: discountAmount,
        };

        // Calculate item subtotal after discount
        const itemSubtotal = currentItem.price * quantity;
        const itemTotalAfterDiscount = itemSubtotal - discountAmount;
        totalAmount += itemTotalAfterDiscount;

        updatedItems.push(updatedItem);
      }

      // Add any items that weren't updated (keep their original quantities)
      currentItems.forEach(item => {
        if (!items.some(updateItem => updateItem.productId === item.productId)) {
          updatedItems.push(item);
          const itemSubtotal = item.price * item.quantity;
          const itemTotalAfterDiscount = itemSubtotal - (itemSubtotal * (item.discountPercentage / 100));
          totalAmount += itemTotalAfterDiscount;
        }
      });

      const quantityLines = quantityChangeLines(currentItems, updatedItems);
      transaction.update(orderRef, {
        items: updatedItems,
        'total amount': totalAmount,
        pendingAmount: totalAmount - (orderData.paidAmount || 0),
        item_count: updatedItems.length,
        isPartialAccepted: true,
        ...(quantityLines.length
          ? { audit: nextOrderAudit(orderData.audit, orderAuditEntry(actor, 'quantity', quantityLines.join('\n'))) }
          : {}),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    const updatedOrderDoc = await orderRef.get();
    const updatedOrderData = updatedOrderDoc.data() || {};

    if (isDeliveredCorrection) {
      try {
        if (orderDataBefore.mongoDeliverySyncStatus === 'synced') {
          await applyDeliveredOrderQuantityCorrection(
            orderDataBefore.outletId,
            orderDataBefore.items || [],
            updatedOrderData.items || [],
            orderDataBefore.tenantId,
          );
        } else {
          await addDeliveredOrderItemsToOutletProducts(
            orderDataBefore.outletId,
            updatedOrderData.items || [],
            orderDataBefore.tenantId,
          );
          await orderRef.update({
            mongoDeliverySyncAt: admin.firestore.FieldValue.serverTimestamp(),
            mongoDeliverySyncStatus: 'synced',
          });
        }
      } catch (stockError) {
        console.error(
          `Order ${orderId} quantity corrected but stock sync failed:`,
          stockError,
        );
      }

      const previousTotal = parseFloat(orderDataBefore['total amount'] || 0);
      const nextTotal = parseFloat(updatedOrderData['total amount'] || 0);
      const totalDelta = nextTotal - previousTotal;
      if (totalDelta !== 0 && orderDataBefore.outletId) {
        try {
          const outletPaymentRef = db.collection('outlet_payments').doc(orderDataBefore.outletId);
          const outletPaymentDoc = await outletPaymentRef.get();
          if (outletPaymentDoc.exists) {
            const outletPaymentData = outletPaymentDoc.data() || {};
            const currentTotalAmount = outletPaymentData.totalAmount || 0;
            const currentPaidAmount = outletPaymentData.paidAmount || 0;
            const currentOrderTotalAmount = outletPaymentData.orderTotalAmount || 0;
            const newTotalAmount = Math.max(0, currentTotalAmount + totalDelta);
            const newOrderTotalAmount = Math.max(0, currentOrderTotalAmount + totalDelta);
            await outletPaymentRef.update({
              totalAmount: newTotalAmount,
              orderTotalAmount: newOrderTotalAmount,
              pendingAmount: Math.max(0, newTotalAmount - currentPaidAmount),
              lastUpdated: admin.firestore.FieldValue.serverTimestamp(),
            });
          }
        } catch (paymentError) {
          console.error(
            `Order ${orderId} quantity corrected but outlet_payments update failed:`,
            paymentError,
          );
        }
      }

      const deliveredDateKey =
        toIstDateKeyFromValue(orderDataBefore.deliveredDate) ||
        toIstDateKeyFromValue(orderDataBefore.updatedAt) ||
        toIstDateKeyFromValue(orderDataBefore['Created at'] || orderDataBefore.createdAt) ||
        getTodayIstDateStr();
      await recastOutletClosingBalancesNow(db, orderDataBefore.outletId, deliveredDateKey);
    }

    await mirrorFirestoreOrder(updatedOrderDoc.id, updatedOrderData);
    res.status(200).json({ 
      message: isDeliveredCorrection
        ? 'Delivered order corrected and balances recalculated'
        : 'Order quantities updated successfully',
      id: updatedOrderDoc.id, 
      ...updatedOrderData 
    });

  } catch (error) {
    console.error('Error updating order quantities:', error);
    if (
      error.message.includes('not found') ||
      error.message.includes('Invalid') ||
      error.message.includes('Cannot')
    ) {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: 'Failed to update order quantities' });
  }
};

// Get assigned utensils for an order
export const getOrderUtensils = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const orderId = req.params.id;

    const orderRef = db.collection('orders').doc(orderId);
    const orderDoc = await orderRef.get();

    if (!orderDoc.exists) {
      return res.status(404).json({ error: 'Order not found' });
    }
    if (denyUnlessTenant(res, orderDoc.data().tenantId, req.tenantId, 'Order not found')) {
      return;
    }

    const orderData = orderDoc.data();
    const utensilsUsed = Array.isArray(orderData.utensilsUsed) ? orderData.utensilsUsed : [];

    // Convert Firestore timestamps to ISO strings for frontend compatibility
    const processedUtensils = utensilsUsed.map(utensil => ({
      utensilId: utensil.utensilId || '',
      name: utensil.name || '',
      type: utensil.type || '',
      usedQuantity: utensil.usedQuantity || utensil.quantity || 0, // Handle both old and new field names
      addedAt: utensil.addedAt ? utensil.addedAt.toDate().toISOString() : null
    }));

    res.status(200).json({
      orderId: orderId,
      utensils: processedUtensils,
      count: processedUtensils.length
    });

  } catch (error) {
    console.error('Error fetching order utensils:', error);
    res.status(500).json({ error: 'Failed to fetch order utensils' });
  }
};

// Add utensils to order (for dispatch)
export const addUtensilsToOrder = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const orderId = req.params.id;
    const { utensils } = req.body; // utensils: [{ utensilId, usedQuantity }]

    if (!utensils || !Array.isArray(utensils) || utensils.length === 0) {
      return res.status(400).json({ error: 'Invalid request body: utensils array is required with utensilId and usedQuantity.' });
    }

    console.log('Adding utensils to order:', { orderId, utensils });

    if (!(await ensureOrderTenant(db, req, res, orderId))) return;

    const orderRef = db.collection('orders').doc(orderId);
    const actor = await orderActor(db, req);
    
    await db.runTransaction(async (transaction) => {
      // STEP 1: READ ALL DOCUMENTS FIRST
      
      // Check if order exists
      const orderDoc = await transaction.get(orderRef);
      if (!orderDoc.exists) {
        throw new Error(`Order ${orderId} not found.`);
      }

      const orderData = orderDoc.data();
      console.log('Order data:', orderData);
      
      // Read all utensil documents first
      const utensilRefs = [];
      const utensilDocs = [];
      
      for (const utensilData of utensils) {
        const { utensilId, usedQuantity } = utensilData;
        
        console.log('Processing utensil:', { utensilId, usedQuantity });
        
        if (!utensilId || usedQuantity === undefined || usedQuantity <= 0) {
          throw new Error(`Invalid utensil data: utensilId and usedQuantity (> 0) are required for each utensil.`);
        }

        // Get utensil from database - try both document ID and utensilId field
        let utensilRef = db.collection('utensils').doc(utensilId);
        let utensilDoc = await transaction.get(utensilRef);
        
        // If not found by document ID, try to find by utensilId field
        if (!utensilDoc.exists) {
          console.log('Utensil not found by document ID, searching by utensilId field...');
          const utensilQuery = await db.collection('utensils').where('utensilId', '==', utensilId).limit(1).get();
          if (!utensilQuery.empty) {
            const foundUtensil = utensilQuery.docs[0];
            utensilRef = db.collection('utensils').doc(foundUtensil.id);
            utensilDoc = await transaction.get(utensilRef);
          }
        }
        
        if (!utensilDoc.exists) {
          throw new Error(`Utensil with id ${utensilId} not found.`);
        }

        const utensil = utensilDoc.data();
        console.log('Found utensil:', utensil);
        
        // Validate quantity constraints
        if (usedQuantity > utensil.quantity) {
          throw new Error(`Cannot add ${usedQuantity} ${utensil.name}. Total available quantity: ${utensil.quantity}`);
        }
        
        if (usedQuantity > utensil.actualQuantity) {
          throw new Error(`Cannot add ${usedQuantity} ${utensil.name}. Available quantity for dispatch: ${utensil.actualQuantity} (Total: ${utensil.quantity})`);
        }

        // Store references and data for later updates
        utensilRefs.push({ utensilRef, utensilData, utensil });
      }

      // STEP 2: PERFORM ALL WRITES
      
      const processedUtensils = [];
      
      for (const { utensilRef, utensilData, utensil } of utensilRefs) {
        const { utensilId, usedQuantity } = utensilData;
        
        // Decrease actualQuantity
        const newActualQuantity = utensil.actualQuantity - usedQuantity;
        console.log('Updating utensil quantity:', { 
          utensilId, 
          currentActualQuantity: utensil.actualQuantity, 
          newActualQuantity, 
          usedQuantity 
        });
        
        transaction.update(utensilRef, {
          actualQuantity: newActualQuantity,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });

        // Add to processed utensils
        processedUtensils.push({
          utensilId: utensilId,
          name: utensil.name,
          type: utensil.type,
          usedQuantity: usedQuantity,
          addedAt: admin.firestore.Timestamp.now(),
        });
      }

      // Update order with utensils
      const currentUtensils = orderData.utensilsUsed || [];
      const updatedUtensils = [...currentUtensils, ...processedUtensils];
      
      console.log('Updating order with utensils:', { 
        currentUtensilsCount: currentUtensils.length, 
        newUtensilsCount: processedUtensils.length,
        totalUtensilsCount: updatedUtensils.length 
      });
      
      const utensilLines = processedUtensils.map((item) => `${item.name} assigned, quantity ${formatAuditQty(item.usedQuantity)}.`);
      transaction.update(orderRef, {
        utensilsUsed: updatedUtensils,
        ...(utensilLines.length
          ? { audit: nextOrderAudit(orderData.audit, orderAuditEntry(actor, 'utensil', utensilLines.join('\n'))) }
          : {}),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    // Fetch and return the updated order
    const updatedOrderDoc = await orderRef.get();
    await mirrorFirestoreOrder(updatedOrderDoc.id, updatedOrderDoc.data());
    res.status(200).json({ 
      message: 'Utensils added to order successfully',
      id: updatedOrderDoc.id, 
      ...updatedOrderDoc.data() 
    });

  } catch (error) {
    console.error('Error adding utensils to order:', error);
    console.error('Error details:', {
      message: error.message,
      stack: error.stack,
      code: error.code
    });
    
    if (error.message.includes('not found') || error.message.includes('Invalid') || error.message.includes('Cannot add') || error.message.includes('Cannot deliver')) {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: 'Failed to add utensils to order', details: error.message });
  }
};

// Deliver order and decrease utensil quantity
export const deliverOrder = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const orderId = req.params.id;
    const { utensils } = req.body; // utensils: [{ utensilId, usedQuantity }]

    console.log('Delivering order:', { orderId, utensils });

    if (!utensils || !Array.isArray(utensils) || utensils.length === 0) {
      return res.status(400).json({ error: 'Invalid request body: utensils array is required with utensilId and usedQuantity.' });
    }

    if (!(await ensureOrderTenant(db, req, res, orderId))) return;

    const orderRef = db.collection('orders').doc(orderId);
    const actor = await orderActor(db, req);
    
    let deliveredOrderData = null;
    await db.runTransaction(async (transaction) => {
      // STEP 1: READ ALL DOCUMENTS FIRST
      
      // Check if order exists
      const orderDoc = await transaction.get(orderRef);
      if (!orderDoc.exists) {
        throw new Error(`Order ${orderId} not found.`);
      }

      const orderData = orderDoc.data();
      deliveredOrderData = orderData;
      console.log('Order data:', orderData);
      
      // Check if order is in dispatched status
      if (orderData.status !== 'dispatched') {
        throw new Error(`Order must be in 'dispatched' status to be delivered. Current status: ${orderData.status}`);
      }

      // Read all utensil documents first
      const utensilRefs = [];
      
      for (const utensilData of utensils) {
        const { utensilId, usedQuantity } = utensilData;
        
        console.log('Processing utensil for delivery:', { utensilId, usedQuantity });
        
        if (!utensilId || usedQuantity === undefined || usedQuantity <= 0) {
          throw new Error(`Invalid utensil data: utensilId and usedQuantity (> 0) are required for each utensil.`);
        }

        // Get utensil from database
        const utensilRef = db.collection('utensils').doc(utensilId);
        const utensilDoc = await transaction.get(utensilRef);
        
        if (!utensilDoc.exists) {
          throw new Error(`Utensil with id ${utensilId} not found.`);
        }

        const utensil = utensilDoc.data();
        console.log('Found utensil for delivery:', utensil);
        
        // Validate quantity constraints for delivery
        if (usedQuantity > utensil.quantity) {
          throw new Error(`Cannot deliver ${usedQuantity} ${utensil.name}. Available quantity: ${utensil.quantity}`);
        }

        // Store references and data for later updates
        utensilRefs.push({ utensilRef, utensilData, utensil });
      }

      // STEP 2: PERFORM ALL WRITES
      
      // Update all utensil quantities
      for (const { utensilRef, utensilData, utensil } of utensilRefs) {
        const { utensilId, usedQuantity } = utensilData;
        
        // Decrease quantity
        const newQuantity = utensil.quantity - usedQuantity;
        console.log('Updating utensil quantity for delivery:', { 
          utensilId, 
          currentQuantity: utensil.quantity, 
          newQuantity, 
          usedQuantity 
        });
        
        transaction.update(utensilRef, {
          quantity: newQuantity,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }

      // Add to status history
      const deliveredTimestamp = admin.firestore.Timestamp.now();
      const historyEntry = {
        from: 'dispatched',
        to: 'delivered',
        changedAt: deliveredTimestamp,
      };

      const updatedHistory = Array.isArray(orderData.statusHistory)
        ? [...orderData.statusHistory, historyEntry]
        : [historyEntry];

      const deliveryLines = [
        `Status: ${orderData.status || 'dispatched'} → delivered.`,
        ...utensilRefs.map(({ utensil, utensilData }) => `${utensil.name}: delivered quantity ${formatAuditQty(utensilData.usedQuantity)}.`),
      ];
      transaction.update(orderRef, {
        status: 'delivered',
        deliveredDate: deliveredTimestamp,
        statusHistory: updatedHistory,
        audit: nextOrderAudit(orderData.audit, orderAuditEntry(actor, 'status', deliveryLines.join('\n'))),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    try {
      await addDeliveredOrderItemsToOutletProducts(
        deliveredOrderData?.outletId,
        deliveredOrderData?.items || [],
        deliveredOrderData?.tenantId,
      );
      await orderRef.update({
        mongoDeliverySyncAt: admin.firestore.FieldValue.serverTimestamp(),
        mongoDeliverySyncStatus: 'synced'
      });
    } catch (mongoSyncError) {
      console.error(
        `Order ${orderId} delivered but failed to sync Products stock:`,
        mongoSyncError
      );
    }

    await recastOutletClosingBalancesNow(
      db,
      deliveredOrderData?.outletId,
      getTodayIstDateStr(),
    );

    // Fetch and return the updated order
    const updatedOrderDoc = await orderRef.get();
    await mirrorFirestoreOrder(updatedOrderDoc.id, updatedOrderDoc.data());
    res.status(200).json({ 
      message: 'Order delivered successfully',
      id: updatedOrderDoc.id, 
      ...updatedOrderDoc.data() 
    });

  } catch (error) {
    console.error('Error delivering order:', error);
    console.error('Error details:', {
      message: error.message,
      stack: error.stack,
      code: error.code
    });
    
    if (error.message.includes('not found') || error.message.includes('Invalid') || error.message.includes('Cannot deliver') || error.message.includes('must be in')) {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: 'Failed to deliver order', details: error.message });
  }
};

const AUTO_DELIVER_STATUSES = ['processing', 'dispatched'];

/**
 * POST /orders/auto-deliver-open
 * Marks processing / dispatched orders as delivered (sets deliveredDate).
 * Intended for the 11:00 PM IST scheduler, before 11:50 PM closing balance.
 */
export const autoDeliverOpenOrders = async (req, res) => {
  const startedAt = new Date();
  try {
    const db = getFirestoreDB();
    const deliveredTimestamp = admin.firestore.Timestamp.now();
    const summary = {
      scanned: 0,
      delivered: 0,
      failed: 0,
      byPreviousStatus: {},
      errors: [],
    };

    const openDocs = [];
    for (const status of AUTO_DELIVER_STATUSES) {
      const snapshot = await db.collection('orders').where('status', '==', status).get();
      snapshot.forEach((doc) => openDocs.push(doc));
    }

    summary.scanned = openDocs.length;
    const tenantDocs = openDocs.filter((doc) => belongsToTenant(doc.data().tenantId, req.tenantId));
    summary.scanned = tenantDocs.length;
    if (tenantDocs.length === 0) {
      return res.status(200).json({
        success: true,
        message: 'No processing or dispatched orders to deliver',
        summary,
        executedAt: startedAt.toISOString(),
      });
    }

    const chunkSize = 400;
    for (let i = 0; i < tenantDocs.length; i += chunkSize) {
      const chunk = tenantDocs.slice(i, i + chunkSize);
      const batch = db.batch();

      chunk.forEach((doc) => {
        const data = doc.data() || {};
        const fromStatus = data.status || 'unknown';
        summary.byPreviousStatus[fromStatus] = (summary.byPreviousStatus[fromStatus] || 0) + 1;
        const historyEntry = {
          from: fromStatus,
          to: 'delivered',
          changedAt: deliveredTimestamp,
        };
        const updatedHistory = Array.isArray(data.statusHistory)
          ? [...data.statusHistory, historyEntry]
          : [historyEntry];

        batch.update(doc.ref, {
          status: 'delivered',
          deliveredDate: data.deliveredDate || deliveredTimestamp,
          statusHistory: updatedHistory,
          audit: nextOrderAudit(
            data.audit,
            orderAuditEntry(
              { userId: '', name: 'System' },
              'status',
              `Status: ${fromStatus} → delivered. Delivered automatically at 11:00 PM.`,
            ),
          ),
          autoDelivered: true,
          deliveredBy: 'auto-11pm',
          autoDeliveredAt: deliveredTimestamp,
          autoDeliveredFrom: fromStatus,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      });

      await batch.commit();
      summary.delivered += chunk.length;

      const recastOutletIds = new Set(
        chunk.map((doc) => doc.data()?.outletId).filter(Boolean),
      );
      await Promise.all(
        [...recastOutletIds].map((outletId) =>
          recastOutletClosingBalancesNow(db, outletId, getTodayIstDateStr()),
        ),
      );

      await Promise.all(
        chunk.map(async (doc) => {
          const data = doc.data() || {};
          let deliverySynced = true;
          try {
            await addDeliveredOrderItemsToOutletProducts(
              data.outletId,
              data.items || [],
              data.tenantId,
            );
            await doc.ref.update({
              mongoDeliverySyncAt: admin.firestore.FieldValue.serverTimestamp(),
              mongoDeliverySyncStatus: 'synced',
            });
          } catch (mongoSyncError) {
            console.error(
              `Auto-deliver: order ${doc.id} marked delivered but product stock sync failed:`,
              mongoSyncError.message,
            );
            deliverySynced = false;
          }

          const fromStatus = data.status || 'unknown';
          const historyEntry = {
            from: fromStatus,
            to: 'delivered',
            changedAt: deliveredTimestamp,
          };
          const updatedHistory = Array.isArray(data.statusHistory)
            ? [...data.statusHistory, historyEntry]
            : [historyEntry];
          await mirrorFirestoreOrder(doc.id, {
            ...data,
            status: 'delivered',
            deliveredDate: data.deliveredDate || deliveredTimestamp,
            statusHistory: updatedHistory,
            autoDelivered: true,
            deliveredBy: 'auto-11pm',
            autoDeliveredAt: deliveredTimestamp,
            autoDeliveredFrom: fromStatus,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            ...(deliverySynced
              ? {
                  mongoDeliverySyncAt: admin.firestore.FieldValue.serverTimestamp(),
                  mongoDeliverySyncStatus: 'synced',
                }
              : {}),
          });
        }),
      );
    }

    return res.status(200).json({
      success: true,
      message: `Marked ${summary.delivered} order(s) as delivered`,
      summary,
      executedAt: startedAt.toISOString(),
      completedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('Error auto-delivering open orders:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to auto-deliver open orders',
      error: error.message,
    });
  }
};

// Restore utensils to inventory and remove from order
export const restoreUtensils = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const orderId = req.params.id;
    const { utensils } = req.body; // utensils: [{ utensilId, usedQuantity }]

    console.log('Restoring utensils:', { orderId, utensils });

    if (!utensils || !Array.isArray(utensils) || utensils.length === 0) {
      return res.status(400).json({ error: 'Invalid request body: utensils array is required with utensilId and usedQuantity.' });
    }

    if (!(await ensureOrderTenant(db, req, res, orderId))) return;

    const orderRef = db.collection('orders').doc(orderId);
    const actor = await orderActor(db, req);
    
    await db.runTransaction(async (transaction) => {
      // STEP 1: READ ALL DOCUMENTS FIRST
      
      // Check if order exists
      const orderDoc = await transaction.get(orderRef);
      if (!orderDoc.exists) {
        throw new Error(`Order ${orderId} not found.`);
      }

      const orderData = orderDoc.data();
      const currentUtensils = orderData.utensilsUsed || [];
      
      // Create a map of current utensils for easy lookup
      const currentUtensilsMap = new Map();
      currentUtensils.forEach(utensil => {
        currentUtensilsMap.set(utensil.utensilId, utensil);
      });

      // Read all utensil documents first
      const utensilRefs = [];
      
      for (const restoreData of utensils) {
        const { utensilId, usedQuantity } = restoreData;
        
        console.log('Processing utensil for restoration:', { utensilId, usedQuantity });
        
        if (!utensilId || usedQuantity === undefined || usedQuantity <= 0) {
          throw new Error(`Invalid utensil data: utensilId and usedQuantity (> 0) are required for each utensil.`);
        }

        // Check if utensil is assigned to this order
        const assignedUtensil = currentUtensilsMap.get(utensilId);
        if (!assignedUtensil) {
          throw new Error(`Utensil ${utensilId} is not assigned to this order.`);
        }

        // Check if trying to restore more than assigned
        if (usedQuantity > assignedUtensil.usedQuantity) {
          throw new Error(`Cannot restore ${usedQuantity} ${assignedUtensil.name}. Only ${assignedUtensil.usedQuantity} assigned to this order.`);
        }

        // Get utensil from database
        const utensilRef = db.collection('utensils').doc(utensilId);
        const utensilDoc = await transaction.get(utensilRef);
        
        if (!utensilDoc.exists) {
          throw new Error(`Utensil with id ${utensilId} not found.`);
        }

        const utensil = utensilDoc.data();
        console.log('Found utensil for restoration:', utensil);
        
        // Store references and data for later updates
        utensilRefs.push({ utensilRef, restoreData, utensil, assignedUtensil });
      }

      // STEP 2: PERFORM ALL WRITES
      
      // Update all utensil quantities
      for (const { utensilRef, restoreData, utensil } of utensilRefs) {
        const { usedQuantity } = restoreData;
        
        // Increase actualQuantity (restore to available inventory)
        const newActualQuantity = utensil.actualQuantity + usedQuantity;
        console.log('Restoring utensil quantity:', { 
          utensilId: utensil.utensilId, 
          currentActualQuantity: utensil.actualQuantity, 
          newActualQuantity, 
          usedQuantity 
        });
        
        transaction.update(utensilRef, {
          actualQuantity: newActualQuantity,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }

      // Remove restored utensils from order
      const updatedUtensils = currentUtensils.map(assignedUtensil => {
        const restoreUtensil = utensils.find(r => r.utensilId === assignedUtensil.utensilId);
        if (!restoreUtensil) {
          return assignedUtensil; // Keep utensils not being restored
        }
        
        // If restoring all assigned quantity, return null to remove
        if (restoreUtensil.usedQuantity >= assignedUtensil.usedQuantity) {
          return null; // Will be filtered out
        }
        
        // If restoring partial quantity, reduce the assigned quantity
        return {
          ...assignedUtensil,
          usedQuantity: assignedUtensil.usedQuantity - restoreUtensil.usedQuantity
        };
      }).filter(utensil => utensil !== null);
      
      const restoreLines = [];
      for (const assigned of currentUtensils) {
        const restoreUtensil = utensils.find((item) => item.utensilId === assigned.utensilId);
        if (!restoreUtensil) continue;
        const name = assigned.name || restoreUtensil.utensilId;
        const beforeQty = assigned.usedQuantity || assigned.quantity || 0;
        if (restoreUtensil.usedQuantity >= beforeQty) {
          restoreLines.push(`${name} returned. Previous quantity was ${formatAuditQty(beforeQty)}.`);
        } else {
          restoreLines.push(`${name} quantity: ${formatAuditQty(beforeQty)} → ${formatAuditQty(beforeQty - restoreUtensil.usedQuantity)}.`);
        }
      }
      
      transaction.update(orderRef, {
        utensilsUsed: updatedUtensils,
        ...(restoreLines.length
          ? { audit: nextOrderAudit(orderData.audit, orderAuditEntry(actor, 'utensil', restoreLines.join('\n'))) }
          : {}),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    // Fetch and return the updated order
    const updatedOrderDoc = await orderRef.get();
    await mirrorFirestoreOrder(updatedOrderDoc.id, updatedOrderDoc.data());
    res.status(200).json({ 
      message: 'Utensils restored successfully',
      id: updatedOrderDoc.id, 
      ...updatedOrderDoc.data() 
    });

  } catch (error) {
    console.error('Error restoring utensils:', error);
    console.error('Error details:', {
      message: error.message,
      stack: error.stack,
      code: error.code
    });
    
    if (error.message.includes('not found') || error.message.includes('Invalid') || error.message.includes('Cannot restore') || error.message.includes('not assigned')) {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: 'Failed to restore utensils', details: error.message });
  }
};

// Update utensil quantity in order
export const updateOrderUtensilQuantity = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const orderId = req.params.id;
    const utensilId = req.params.utensilId;
    const { usedQuantity } = req.body;

    if (!usedQuantity || usedQuantity <= 0) {
      return res.status(400).json({ error: 'Quantity must be greater than 0' });
    }

    if (!(await ensureOrderTenant(db, req, res, orderId))) return;

    const orderRef = db.collection('orders').doc(orderId);
    const actor = await orderActor(db, req);
    
    await db.runTransaction(async (transaction) => {
      // Check if order exists
      const orderDoc = await transaction.get(orderRef);
      if (!orderDoc.exists) {
        throw new Error(`Order ${orderId} not found.`);
      }

      const orderData = orderDoc.data();
      const currentUtensils = orderData.utensilsUsed || [];
      
      // Find the utensil in the order
      const utensilIndex = currentUtensils.findIndex(utensil => utensil.utensilId === utensilId);
      if (utensilIndex === -1) {
        throw new Error(`Utensil ${utensilId} is not assigned to this order.`);
      }

      const currentUtensil = currentUtensils[utensilIndex];
      const currentQuantity = currentUtensil.usedQuantity || currentUtensil.quantity || 0;
      
      // Calculate the difference in quantity
      const quantityDifference = usedQuantity - currentQuantity;
      
      if (quantityDifference === 0) {
        throw new Error(`Quantity is already ${usedQuantity}. No changes needed.`);
      }

      // Get utensil from database to check availability
      const utensilRef = db.collection('utensils').doc(utensilId);
      const utensilDoc = await transaction.get(utensilRef);
      
      if (!utensilDoc.exists) {
        throw new Error(`Utensil with id ${utensilId} not found.`);
      }

      const utensil = utensilDoc.data();
      
      // If increasing quantity, check if enough is available
      if (quantityDifference > 0) {
        if (utensil.actualQuantity < quantityDifference) {
          throw new Error(`Cannot increase to ${quantity} ${utensil.name}. Only ${utensil.actualQuantity} available for dispatch.`);
        }
        
        // Decrease actualQuantity
        const newActualQuantity = utensil.actualQuantity - quantityDifference;
        transaction.update(utensilRef, {
          actualQuantity: newActualQuantity,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      } else {
        // If decreasing quantity, increase actualQuantity
        const newActualQuantity = utensil.actualQuantity + Math.abs(quantityDifference);
        transaction.update(utensilRef, {
          actualQuantity: newActualQuantity,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }

      // Update the utensil quantity in the order
      const updatedUtensils = [...currentUtensils];
      updatedUtensils[utensilIndex] = {
        ...currentUtensil,
        usedQuantity: usedQuantity
      };
      
      const utensilName = currentUtensil.name || utensil.name || utensilId;
      transaction.update(orderRef, {
        utensilsUsed: updatedUtensils,
        audit: nextOrderAudit(
          orderData.audit,
          orderAuditEntry(
            actor,
            'utensil',
            `${utensilName} quantity: ${formatAuditQty(currentQuantity)} → ${formatAuditQty(usedQuantity)}.`,
          ),
        ),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    // Fetch and return the updated order
    const updatedOrderDoc = await orderRef.get();
    await mirrorFirestoreOrder(updatedOrderDoc.id, updatedOrderDoc.data());
    res.status(200).json({ 
      message: 'Utensil quantity updated successfully',
      id: updatedOrderDoc.id, 
      ...updatedOrderDoc.data() 
    });

  } catch (error) {
    console.error('Error updating utensil quantity:', error);
    if (error.message.includes('not found') || error.message.includes('Invalid') || error.message.includes('Cannot increase') || error.message.includes('not assigned') || error.message.includes('already')) {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: 'Failed to update utensil quantity' });
  }
};

// Remove utensil from order
export const removeUtensilFromOrder = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const orderId = req.params.id;
    const utensilId = req.params.utensilId;

    if (!(await ensureOrderTenant(db, req, res, orderId))) return;

    const orderRef = db.collection('orders').doc(orderId);
    const actor = await orderActor(db, req);
    
    await db.runTransaction(async (transaction) => {
      // Check if order exists
      const orderDoc = await transaction.get(orderRef);
      if (!orderDoc.exists) {
        throw new Error(`Order ${orderId} not found.`);
      }

      const orderData = orderDoc.data();
      const currentUtensils = orderData.utensilsUsed || [];
      
      // Find the utensil in the order
      const utensilIndex = currentUtensils.findIndex(utensil => utensil.utensilId === utensilId);
      if (utensilIndex === -1) {
        throw new Error(`Utensil ${utensilId} is not assigned to this order.`);
      }

      const utensilToRemove = currentUtensils[utensilIndex];
      const quantityToRestore = utensilToRemove.usedQuantity || utensilToRemove.quantity || 0;

      // Get utensil from database to restore quantity
      const utensilRef = db.collection('utensils').doc(utensilId);
      const utensilDoc = await transaction.get(utensilRef);
      
      if (!utensilDoc.exists) {
        throw new Error(`Utensil with id ${utensilId} not found.`);
      }

      const utensil = utensilDoc.data();
      
      // Restore the quantity to actualQuantity
      const newActualQuantity = utensil.actualQuantity + quantityToRestore;
      transaction.update(utensilRef, {
        actualQuantity: newActualQuantity,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });

      // Remove the utensil from the order
      const updatedUtensils = currentUtensils.filter((_, index) => index !== utensilIndex);
      
      const removedName = utensilToRemove.name || utensil.name || utensilId;
      transaction.update(orderRef, {
        utensilsUsed: updatedUtensils,
        audit: nextOrderAudit(
          orderData.audit,
          orderAuditEntry(
            actor,
            'utensil',
            `${removedName} removed. Previous quantity was ${formatAuditQty(quantityToRestore)}.`,
          ),
        ),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    });

    // Fetch and return the updated order
    const updatedOrderDoc = await orderRef.get();
    await mirrorFirestoreOrder(updatedOrderDoc.id, updatedOrderDoc.data());
    res.status(200).json({ 
      message: 'Utensil removed from order successfully',
      id: updatedOrderDoc.id, 
      ...updatedOrderDoc.data() 
    });

  } catch (error) {
    console.error('Error removing utensil from order:', error);
    if (error.message.includes('not found') || error.message.includes('not assigned')) {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: 'Failed to remove utensil from order' });
  }
};

// Orders Report API
export const getOrdersReport = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const { 
      startDate, 
      endDate, 
      outletId, 
      page = 1, 
      limit = 20 
    } = req.query;

    // Validate required parameters
    if (!startDate || !endDate) {
      return res.status(400).json({
        success: false,
        message: 'startDate and endDate are required parameters'
      });
    }

    // IST calendar day boundaries (matches opening/closing balance and ledger UI)
    const { startTimestamp, endTimestamp } = getIstReportRangeTimestamps(startDate, endDate);

    // Build query - only include delivered orders filtered by deliveredDate
    let query = db.collection('orders')
      .where('status', '==', 'delivered')
      .where('deliveredDate', '>=', startTimestamp)
      .where('deliveredDate', '<=', endTimestamp)
      .orderBy('deliveredDate', 'desc');

    // Add outlet filter if provided
    if (outletId) {
      query = query.where('outletId', '==', outletId);
    }

    // Get total count for pagination
    const totalSnapshot = await query.get();
    const tenantDocs = totalSnapshot.docs.filter((doc) =>
      belongsToTenant(doc.data().tenantId, req.tenantId)
    );
    const total = tenantDocs.length;
    const totalPages = Math.ceil(total / parseInt(limit));

    // Apply pagination
    const offset = (parseInt(page) - 1) * parseInt(limit);
    const snapshotDocs = tenantDocs.slice(offset, offset + parseInt(limit));

    // Process orders data — amount must match daily snapshot (items after discount)
    const orders = snapshotDocs.map(doc => {
      const data = doc.data();
      const orderAmount = getOrderLedgerAmount(data);

      return {
        id: doc.id,
        "parent orderId": data["parent orderId"] || data.orderId,
        outlet: data.outletName || data.outlet,
        status: data.status,
        "total amount": orderAmount, // Use calculated amount after discounts
        "Created at": data["Created at"],
        "deliveredDate": data.deliveredDate || null, // Delivery date when status is 'delivered'
        "payment status": data["payment status"] || data.paymentStatus
      };
    });

    res.status(200).json({
      success: true,
      data: orders,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: total,
        totalPages: totalPages
      }
    });

  } catch (error) {
    console.error('Orders report error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to generate orders report',
      error: error.message
    });
  }
};

// Helper function to escape CSV values
const escapeCSV = (value) => {
  if (value === null || value === undefined) {
    return '';
  }
  const stringValue = String(value);
  // If value contains comma, newline, or double quote, wrap in quotes and escape quotes
  if (stringValue.includes(',') || stringValue.includes('\n') || stringValue.includes('"')) {
    return `"${stringValue.replace(/"/g, '""')}"`;
  }
  return stringValue;
};

const toJsDate = (value) => {
  if (!value) return null;
  if (typeof value.toDate === 'function') return value.toDate();
  if (typeof value === 'object' && value._seconds != null) {
    return new Date(value._seconds * 1000);
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const toIsoDate = (value) => {
  const date = toJsDate(value);
  return date ? date.toISOString() : '';
};

const isBeforeCutoff = (value, selectedDate) => {
  const date = toJsDate(value);
  return date != null && date < selectedDate;
};

const formatItemsForCSV = (items = []) =>
  (items || [])
    .map((item) => `${item.name || ''} (Qty: ${item.quantity || 0}, Price: ${item.price || 0})`)
    .join('; ');

const loadTenantDocsBeforeDate = async (db, collectionName, dateField, selectedTimestamp, tenantId) => {
  try {
    const snapshot = await db.collection(collectionName).where(dateField, '<', selectedTimestamp).get();
    return snapshot.docs.filter((doc) => belongsToTenant(doc.data().tenantId, tenantId));
  } catch (error) {
    console.warn(`Falling back to full scan for ${collectionName}:`, error.message);
    const snapshot = await db.collection(collectionName).get();
    const selectedDate = selectedTimestamp.toDate();
    return snapshot.docs.filter((doc) => {
      const data = doc.data();
      return belongsToTenant(data.tenantId, tenantId) && isBeforeCutoff(data[dateField], selectedDate);
    });
  }
};

const loadPaymentsBeforeDate = async (db, selectedTimestamp, tenantId) => {
  const selectedDate = selectedTimestamp.toDate();
  try {
    const [byPaymentDate, byCreatedAt] = await Promise.all([
      db.collection('payments').where('paymentDate', '<', selectedTimestamp).get(),
      db.collection('payments').where('createdAt', '<', selectedTimestamp).get(),
    ]);
    const docsById = new Map();
    byPaymentDate.docs.forEach((doc) => docsById.set(doc.id, doc));
    byCreatedAt.docs.forEach((doc) => {
      if (doc.data().paymentDate != null) return;
      docsById.set(doc.id, doc);
    });
    return [...docsById.values()].filter((doc) => belongsToTenant(doc.data().tenantId, tenantId));
  } catch (error) {
    console.warn('Falling back to full scan for payments:', error.message);
    const snapshot = await db.collection('payments').get();
    return snapshot.docs.filter((doc) => {
      const data = doc.data();
      if (!belongsToTenant(data.tenantId, tenantId)) return false;
      const recordDate = data.paymentDate != null ? data.paymentDate : data.createdAt;
      return isBeforeCutoff(recordDate, selectedDate);
    });
  }
};

const archiveAndDeleteDocs = async (db, docs, archiveCollection, selectedDate, reason) => {
  const batchSize = 250;
  let deletedCount = 0;

  for (let i = 0; i < docs.length; i += batchSize) {
    const batch = db.batch();
    const currentBatch = docs.slice(i, i + batchSize);

    for (const doc of currentBatch) {
      batch.set(db.collection(archiveCollection).doc(doc.id), {
        ...doc.data(),
        originalId: doc.id,
        deletedAt: admin.firestore.FieldValue.serverTimestamp(),
        deletedDate: selectedDate.toISOString(),
        archivedReason: reason,
      });
      batch.delete(doc.ref);
    }

    await batch.commit();
    deletedCount += currentBatch.length;
  }

  return deletedCount;
};

// Helper function to generate CSV from deleted records
const generateDeletedRecordsCSV = ({
  ordersData,
  returnsData,
  paymentsData,
  paymentRequestsData,
  selectedDate,
}) => {
  const orderHeaders = [
    'Order ID',
    'Parent Order ID',
    'Outlet ID',
    'Outlet Name',
    'Delivery Address',
    'Total Amount',
    'Paid Amount',
    'Pending Amount',
    'Status',
    'Payment Status',
    'Item Count',
    'Created At',
    'Vehicle Number',
    'Invoice Date',
    'Payment ID',
    'Items (Product Name, Quantity, Price)'
  ];

  const orderRows = ordersData.map(order => [
    escapeCSV(order.orderId),
    escapeCSV(order.parentOrderId),
    escapeCSV(order.outletId),
    escapeCSV(order.outletName),
    escapeCSV(order.deliveryAddress),
    escapeCSV(order.totalAmount),
    escapeCSV(order.paidAmount),
    escapeCSV(order.pendingAmount),
    escapeCSV(order.status),
    escapeCSV(order.paymentStatus),
    escapeCSV(order.itemCount),
    escapeCSV(order.createdAt),
    escapeCSV(order.vehicleNumber),
    escapeCSV(order.invoiceDate),
    escapeCSV(order.paymentId),
    escapeCSV(formatItemsForCSV(order.items))
  ]);

  const returnHeaders = [
    'Return ID',
    'Outlet ID',
    'Outlet Name',
    'Status',
    'Total Amount',
    'Created At',
    'Collected Date',
    'Items (Product Name, Quantity, Price)'
  ];

  const returnRows = returnsData.map((returnOrder) => [
    escapeCSV(returnOrder.returnId),
    escapeCSV(returnOrder.outletId),
    escapeCSV(returnOrder.outletName),
    escapeCSV(returnOrder.status),
    escapeCSV(returnOrder.totalAmount),
    escapeCSV(returnOrder.createdAt),
    escapeCSV(returnOrder.collectedDate),
    escapeCSV(formatItemsForCSV(returnOrder.items))
  ]);

  const paymentHeaders = [
    'Payment ID',
    'Outlet ID',
    'Outlet Name',
    'Amount',
    'Payment Mode',
    'Status',
    'Payment Date',
    'Created At',
    'Remarks'
  ];

  const paymentRows = paymentsData.map((payment) => [
    escapeCSV(payment.paymentId),
    escapeCSV(payment.outletId),
    escapeCSV(payment.outletName),
    escapeCSV(payment.amount),
    escapeCSV(payment.paymentMode),
    escapeCSV(payment.status),
    escapeCSV(payment.paymentDate),
    escapeCSV(payment.createdAt),
    escapeCSV(payment.remarks)
  ]);

  const paymentRequestHeaders = [
    'Request ID',
    'Outlet ID',
    'Outlet Name',
    'Amount',
    'Payment Mode',
    'Status',
    'Created At',
    'Remarks'
  ];

  const paymentRequestRows = paymentRequestsData.map((request) => [
    escapeCSV(request.requestId),
    escapeCSV(request.outletId),
    escapeCSV(request.outletName),
    escapeCSV(request.amount),
    escapeCSV(request.paymentMode),
    escapeCSV(request.status),
    escapeCSV(request.createdAt),
    escapeCSV(request.remarks)
  ]);

  const metadata = [
    `# Deleted Records Report`,
    `# Selected Date: ${selectedDate.toISOString()}`,
    `# Total Orders Deleted: ${ordersData.length}`,
    `# Total Return Orders Deleted: ${returnsData.length}`,
    `# Total Payments Deleted: ${paymentsData.length}`,
    `# Total Payment Requests Deleted: ${paymentRequestsData.length}`,
    `# Generated At: ${new Date().toISOString()}`,
    `#`,
    ''
  ];

  return [
    metadata.join('\n'),
    '# Orders',
    orderHeaders.join(','),
    ...orderRows.map((row) => row.join(',')),
    '',
    '# Return Orders',
    returnHeaders.join(','),
    ...returnRows.map((row) => row.join(',')),
    '',
    '# Payments',
    paymentHeaders.join(','),
    ...paymentRows.map((row) => row.join(',')),
    '',
    '# Payment Requests',
    paymentRequestHeaders.join(','),
    ...paymentRequestRows.map((row) => row.join(',')),
  ].join('\n');
};

// Delete orders, return orders, and payments created before a selected date and archive them
export const deleteOrdersByDate = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const { date } = req.body; // Expected format: "2025-12-31" or ISO date string

    // Validate date parameter
    if (!date) {
      return res.status(400).json({
        success: false,
        message: 'Date parameter is required. Please provide a date in format: "YYYY-MM-DD" or ISO date string'
      });
    }

    // Parse and validate the date
    let selectedDate;
    try {
      // Try parsing as ISO string or date string
      selectedDate = new Date(date);
      if (isNaN(selectedDate.getTime())) {
        throw new Error('Invalid date format');
      }
    } catch (error) {
      return res.status(400).json({
        success: false,
        message: 'Invalid date format. Please provide a valid date in format: "YYYY-MM-DD" or ISO date string'
      });
    }

    const selectedDateKey = String(date).slice(0, 10);
    const todayIst = getTodayIstDateStr();
    const [todayYear, todayMonth, todayDay] = todayIst.split('-').map(Number);
    const cutoffMonthStart = new Date(Date.UTC(todayYear, todayMonth - 1 - 2, 1));
    const cutoffLastDay = new Date(Date.UTC(cutoffMonthStart.getUTCFullYear(), cutoffMonthStart.getUTCMonth() + 1, 0)).getUTCDate();
    const cutoffDay = Math.min(todayDay, cutoffLastDay);
    const latestAllowedDateKey = `${cutoffMonthStart.getUTCFullYear()}-${String(cutoffMonthStart.getUTCMonth() + 1).padStart(2, '0')}-${String(cutoffDay).padStart(2, '0')}`;

    if (!/^\d{4}-\d{2}-\d{2}$/.test(selectedDateKey) || selectedDateKey > latestAllowedDateKey) {
      return res.status(400).json({
        success: false,
        message: 'Dates from the last 2 months cannot be selected',
      });
    }

    // Convert to Firestore Timestamp (start of the selected date)
    const selectedTimestamp = admin.firestore.Timestamp.fromDate(selectedDate);
    
    console.log(`Deleting orders, returns, and payments created before: ${selectedDate.toISOString()}`);

    // Query orders created before the selected date
    const ordersQuery = db.collection('orders')
      .where('Created at', '<', selectedTimestamp)
      .orderBy('Created at', 'desc');

    const ordersSnapshot = await ordersQuery.get();
    const ordersToDelete = ordersSnapshot.docs.filter((doc) =>
      belongsToTenant(doc.data().tenantId, req.tenantId)
    );
    const deletedOrdersData = []; // Store full order data for CSV
    let deletedCount = 0;

    // Process orders in batches (Firestore batch limit is 500 operations)
    // Each order requires 2 operations: 1 set (archive) + 1 delete
    const batchSize = 250;
    for (let i = 0; i < ordersToDelete.length; i += batchSize) {
      const batch = db.batch();
      const currentBatch = ordersToDelete.slice(i, i + batchSize);

      for (const orderDoc of currentBatch) {
        const orderData = orderDoc.data();
        const orderId = orderDoc.id;

        // Store full order data for CSV generation
        const createdAt = orderData['Created at'];
        const createdAtDate = createdAt ? (createdAt.toDate ? createdAt.toDate() : new Date(createdAt._seconds * 1000)) : null;
        
        deletedOrdersData.push({
          orderId: orderId,
          parentOrderId: orderData['parent orderId'] || orderId,
          outletId: orderData.outletId || '',
          outletName: orderData.outlet || '',
          deliveryAddress: orderData['delivery address'] || '',
          totalAmount: orderData['total amount'] || 0,
          paidAmount: orderData.paidAmount || 0,
          pendingAmount: orderData.pendingAmount || 0,
          status: orderData.status || '',
          paymentStatus: orderData['payment status'] || '',
          itemCount: orderData['item_count'] || 0,
          createdAt: createdAtDate ? createdAtDate.toISOString() : '',
          vehicleNumber: orderData.vehicleNumber || '',
          invoiceDate: orderData.invoiceDate ? (orderData.invoiceDate.toDate ? orderData.invoiceDate.toDate().toISOString() : new Date(orderData.invoiceDate._seconds * 1000).toISOString()) : '',
          paymentId: orderData.paymentId || '',
          items: orderData.items || []
        });

        // Add metadata for archived order
        const archivedOrderData = {
          ...orderData,
          originalOrderId: orderId,
          deletedAt: admin.firestore.FieldValue.serverTimestamp(),
          deletedDate: selectedDate.toISOString(),
          archivedReason: 'Deleted before selected date'
        };

        // Add to deleted_orders collection
        const archivedOrderRef = db.collection('deleted_orders').doc(orderId);
        batch.set(archivedOrderRef, archivedOrderData);

        // Delete from orders collection
        const orderRef = db.collection('orders').doc(orderId);
        batch.delete(orderRef);
      }

      // Commit the batch
      await batch.commit();
      deletedCount += currentBatch.length;
      await deleteMirroredOrders(currentBatch.map((orderDoc) => orderDoc.id));
      console.log(`Processed batch: ${currentBatch.length} orders archived and deleted`);
    }

    const returnsToDelete = await loadTenantDocsBeforeDate(
      db,
      'returns',
      'createdAt',
      selectedTimestamp,
      req.tenantId,
    );
    const deletedReturnsData = returnsToDelete.map((returnDoc) => {
      const returnData = returnDoc.data();
      return {
        returnId: returnData.returnId || returnDoc.id,
        outletId: returnData.outletId || '',
        outletName: returnData.outlet || returnData.outletName || '',
        status: returnData.status || '',
        totalAmount: returnData.totalAmount || 0,
        createdAt: toIsoDate(returnData.createdAt),
        collectedDate: toIsoDate(returnData.collectedDate),
        items: returnData.items || [],
      };
    });
    const deletedReturnsCount = await archiveAndDeleteDocs(
      db,
      returnsToDelete,
      'deleted_returns',
      selectedDate,
      'Deleted before selected date',
    );

    const paymentsToDelete = await loadPaymentsBeforeDate(db, selectedTimestamp, req.tenantId);
    const deletedPaymentsData = paymentsToDelete.map((paymentDoc) => {
      const paymentData = paymentDoc.data();
      return {
        paymentId: paymentData.paymentId || paymentDoc.id,
        outletId: paymentData.outletId || '',
        outletName: paymentData.outletName || paymentData.outlet || '',
        amount: paymentData.amount || 0,
        paymentMode: paymentData.paymentMode || '',
        status: paymentData.status || '',
        paymentDate: toIsoDate(paymentData.paymentDate),
        createdAt: toIsoDate(paymentData.createdAt),
        remarks: paymentData.remarks || '',
      };
    });
    const deletedPaymentsCount = await archiveAndDeleteDocs(
      db,
      paymentsToDelete,
      'deleted_payments',
      selectedDate,
      'Deleted before selected date',
    );

    const paymentRequestsToDelete = await loadTenantDocsBeforeDate(
      db,
      'payment_requests',
      'createdAt',
      selectedTimestamp,
      req.tenantId,
    );
    const deletedPaymentRequestsData = paymentRequestsToDelete.map((requestDoc) => {
      const requestData = requestDoc.data();
      return {
        requestId: requestDoc.id,
        outletId: requestData.outletId || '',
        outletName: requestData.outletName || requestData.outlet || '',
        amount: requestData.amount || 0,
        paymentMode: requestData.paymentMode || '',
        status: requestData.status || '',
        createdAt: toIsoDate(requestData.createdAt),
        remarks: requestData.remarks || '',
      };
    });
    const deletedPaymentRequestsCount = await archiveAndDeleteDocs(
      db,
      paymentRequestsToDelete,
      'deleted_payment_requests',
      selectedDate,
      'Deleted before selected date',
    );

    console.log(
      `Successfully deleted ${deletedCount} orders, ${deletedReturnsCount} returns, ${deletedPaymentsCount} payments, and ${deletedPaymentRequestsCount} payment requests created before ${selectedDate.toISOString()}`,
    );

    const csvContent = generateDeletedRecordsCSV({
      ordersData: deletedOrdersData,
      returnsData: deletedReturnsData,
      paymentsData: deletedPaymentsData,
      paymentRequestsData: deletedPaymentRequestsData,
      selectedDate,
    });

    const fileName = `deleted_orders_${selectedDate.toISOString().split('T')[0]}.csv`;
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.status(200).send(csvContent);

  } catch (error) {
    console.error('Error deleting orders by date:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to delete orders by date',
      error: error.message
    });
  }
};

// Migration: Backfill deliveredDate for existing delivered orders
export const backfillDeliveredDate = async (req, res) => {
  try {
    const db = getFirestoreDB();
    
    // Find all orders with status "delivered" that don't have deliveredDate
    const deliveredOrdersSnapshot = await db.collection('orders')
      .where('status', '==', 'delivered')
      .get();

    const ordersToUpdate = [];
    
    deliveredOrdersSnapshot.forEach((doc) => {
      const orderData = doc.data();

      if (!belongsToTenant(orderData.tenantId, req.tenantId)) {
        return;
      }
      
      // Skip if deliveredDate already exists
      if (orderData.deliveredDate) {
        return;
      }
      
      // Extract delivery date from statusHistory
      let deliveredTimestamp = null;
      
      if (orderData.statusHistory && Array.isArray(orderData.statusHistory)) {
        // Find the status history entry where status changed to "delivered"
        const deliveredEntry = orderData.statusHistory.find(
          entry => entry.to === 'delivered'
        );
        
        if (deliveredEntry && deliveredEntry.changedAt) {
          // Use the timestamp from statusHistory
          deliveredTimestamp = deliveredEntry.changedAt;
        } else if (orderData.updatedAt) {
          // Fallback: use updatedAt if statusHistory doesn't have the entry
          deliveredTimestamp = orderData.updatedAt;
        }
      } else if (orderData.updatedAt) {
        // Fallback: use updatedAt if statusHistory doesn't exist
        deliveredTimestamp = orderData.updatedAt;
      }
      
      if (deliveredTimestamp) {
        ordersToUpdate.push({
          docRef: doc.ref,
          orderId: doc.id,
          deliveredDate: deliveredTimestamp,
          orderData,
        });
      }
    });

    if (ordersToUpdate.length === 0) {
      return res.status(200).json({
        success: true,
        message: 'No orders need to be updated. All delivered orders already have deliveredDate.',
        updatedCount: 0
      });
    }

    // Update orders in batches (Firestore batch limit is 500)
    const batchSize = 500;
    let updatedCount = 0;
    const errors = [];

    for (let i = 0; i < ordersToUpdate.length; i += batchSize) {
      const batch = db.batch();
      const currentBatch = ordersToUpdate.slice(i, i + batchSize);

      currentBatch.forEach(({ docRef, orderId, deliveredDate }) => {
        try {
          batch.update(docRef, {
            deliveredDate: deliveredDate
          });
        } catch (error) {
          errors.push({ orderId, error: error.message });
        }
      });

      try {
        await batch.commit();
        updatedCount += currentBatch.length;
        await Promise.all(
          currentBatch.map(({ orderId, deliveredDate, orderData: existingOrder }) =>
            mirrorFirestoreOrder(orderId, { ...existingOrder, deliveredDate })
          )
        );
        console.log(`Updated batch ${Math.floor(i / batchSize) + 1}: ${currentBatch.length} orders`);
      } catch (error) {
        console.error(`Error updating batch ${Math.floor(i / batchSize) + 1}:`, error);
        errors.push({ batch: Math.floor(i / batchSize) + 1, error: error.message });
      }
    }

    res.status(200).json({
      success: true,
      message: `Migration completed. Updated ${updatedCount} orders with deliveredDate.`,
      updatedCount: updatedCount,
      totalFound: deliveredOrdersSnapshot.size,
      errors: errors.length > 0 ? errors : undefined
    });

  } catch (error) {
    console.error('Error backfilling deliveredDate:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to backfill deliveredDate',
      error: error.message
    });
  }
};
