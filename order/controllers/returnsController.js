import { getFirestoreDB } from '../../util/firebase.js';
import { getIstReportRangeTimestamps } from '../../util/istDateBoundaries.js';
import {
  subtractCollectedReturnItemsFromOutletProducts,
  applyCollectedReturnQuantityCorrection,
} from '../../util/outletProductsStock.js';
import {
  recastOutletClosingBalancesNow,
  toIstDateKeyFromValue,
  getTodayIstDateStr,
} from '../services/closingBalanceRecalc.js';
import { ReturnOrder, ReturnOrderStatus } from '../models/returnOrder.js';
import { belongsToTenant, canonicalizeTenantId, denyUnlessTenant } from '../../util/tenantMiddleware.js';
import { isMissingIndexError, readPage, warnMissingIndex } from '../../util/tenantPage.js';
import admin from 'firebase-admin';

// Generate Return ID in format RET-00000001
const generateReturnId = async () => {
  const db = getFirestoreDB();
  const snapshot = await db.collection('returns').orderBy('createdAt', 'desc').limit(1).get();
  let lastId = 0;
  if (!snapshot.empty) {
    const lastDoc = snapshot.docs[0];
    const id = lastDoc.data().returnId;
    lastId = parseInt(id.replace('RET-', ''));
  }
  const newId = lastId + 1;
  return `RET-${newId.toString().padStart(8, '0')}`;
};

// Create Return Order
export const createReturn = async (req, res) => {
  try {
    const {
      items = [],
      outletId,
      outlet,
      totalAmount,
      notes = '',
      includesDiscounts = false,
    } = req.body;

    if (!items.length || !outletId || !outlet || totalAmount == null) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const db = getFirestoreDB();
    const returnId = await generateReturnId();

    const returnOrder = new ReturnOrder({
      returnId,
      outletId,
      outlet,
      items,
      totalAmount,
      includesDiscounts,
      notes,
    });

    await db.collection('returns').doc(returnId).set({ ...returnOrder, tenantId: req.tenantId });
    res.status(201).json({ message: 'Return order created successfully', id: returnId });
  } catch (error) {
    console.error('Error creating return order:', error);
    res.status(500).json({ error: 'Failed to create return order' });
  }
};

// Get All Return Orders with Pagination
export const getAllReturns = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const { _start = 0, _end = 10, _sort = 'createdAt', _order = 'desc', outletId } = req.query;

    // Parse pagination parameters
    const start = parseInt(_start, 10);
    const end = parseInt(_end, 10);
    const sortField = _sort || 'createdAt';
    const order = _order === 'asc' ? 'asc' : 'desc';
    const pageSize = Math.max(0, end - start) || 10;
    const indexedSorts = new Set(['createdAt', 'returnId']);
    const tenantId = canonicalizeTenantId(req.tenantId);

    if (
      tenantId &&
      indexedSorts.has(sortField) &&
      Number.isFinite(start) &&
      start >= 0 &&
      Number.isFinite(end) &&
      pageSize <= 200
    ) {
      try {
        let indexed = db.collection('returns').where('tenantId', '==', tenantId);
        if (outletId) indexed = indexed.where('outletId', '==', outletId);
        const page = await readPage(indexed, {
          orderField: sortField,
          direction: order,
          start,
          limit: pageSize,
        });
        const returns = page.docs
          .map((doc) => ({ id: doc.id, ...doc.data() }))
          .filter((returnOrder) => !returnOrder.archived);
        if (returns.length === page.docs.length) {
          res.setHeader('X-Total-Count', page.total);
          res.setHeader('Access-Control-Expose-Headers', 'X-Total-Count');
          res.status(200).json(returns);
          return;
        }
      } catch (error) {
        if (!isMissingIndexError(error)) throw error;
        warnMissingIndex('Return list', error);
      }
    }

    // Fetch all returns when the indexed page cannot be used yet.
    const snapshot = await db.collection('returns').get();

    // Process returns data
    let returns = snapshot.docs
      .map(doc => ({
      id: doc.id,
      ...doc.data()
    }))
      .filter((returnOrder) => belongsToTenant(returnOrder.tenantId, req.tenantId));

    // Filter out archived returns
    returns = returns.filter(returnOrder => !returnOrder.archived);
    if (outletId) {
      returns = returns.filter((returnOrder) => returnOrder.outletId === outletId);
    }

    // Sort in memory
    returns.sort((a, b) => {
      let aVal = a[sortField];
      let bVal = b[sortField];

      // Handle different data types
      if (aVal === undefined || aVal === null) aVal = '';
      if (bVal === undefined || bVal === null) bVal = '';

      // Handle dates (Firestore Timestamps)
      if (aVal && typeof aVal.toDate === 'function') {
        aVal = aVal.toDate().getTime();
      }
      if (bVal && typeof bVal.toDate === 'function') {
        bVal = bVal.toDate().getTime();
      }

      // Compare values
      if (order === 'asc') {
        return aVal > bVal ? 1 : aVal < bVal ? -1 : 0;
      } else {
        return aVal < bVal ? 1 : aVal > bVal ? -1 : 0;
      }
    });

    // Get total count (after filtering)
    const total = returns.length;

    // Apply pagination
    const paginatedReturns = returns.slice(start, end);

    // Set headers for pagination (React Admin format)
    res.setHeader('X-Total-Count', total);
    res.setHeader('Access-Control-Expose-Headers', 'X-Total-Count');

    res.status(200).json(paginatedReturns);
  } catch (error) {
    console.error('Error fetching return orders:', error);
    res.status(500).json({ error: 'Failed to fetch return orders', details: error.message });
  }
};

// Get Return Order by ID
export const getReturnById = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const returnId = req.params.id;
    const doc = await db.collection('returns').doc(returnId).get();

    if (!doc.exists) {
      return res.status(404).json({ error: 'Return order not found' });
    }
    if (denyUnlessTenant(res, doc.data().tenantId, req.tenantId, 'Return order not found')) {
      return;
    }

    res.status(200).json({ id: doc.id, ...doc.data() });
  } catch (error) {
    console.error('Error getting return order:', error);
    res.status(500).json({ error: 'Failed to fetch return order' });
  }
};

// Update Return Status
export const updateReturn = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const returnId = req.params.id;
    const { status } = req.body;

    // Validation
    if (!status) {
      return res.status(400).json({ 
        error: 'Status is required' 
      });
    }

    const validStatuses = Object.values(ReturnOrderStatus);
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ 
        error: `Invalid status. Must be one of: ${validStatuses.join(', ')}` 
      });
    }

    // Check if return exists
    const returnDoc = await db.collection('returns').doc(returnId).get();
    if (!returnDoc.exists) {
      return res.status(404).json({ 
        error: 'Return order not found' 
      });
    }
    if (denyUnlessTenant(res, returnDoc.data().tenantId, req.tenantId, 'Return order not found')) {
      return;
    }

    const prevData = returnDoc.data();
    const prevStatus = prevData.status;

    const updatePayload = {
      status,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    if (status === 'collected' && prevStatus !== 'collected') {
      updatePayload.collectedDate = admin.firestore.Timestamp.now();
    } else if (prevStatus === 'collected' && status !== 'collected') {
      updatePayload.collectedDate = admin.firestore.FieldValue.delete();
    }

    await db.collection('returns').doc(returnId).update(updatePayload);

    if (status === 'collected' && prevStatus !== 'collected') {
      try {
        await subtractCollectedReturnItemsFromOutletProducts(
          prevData.outletId,
          prevData.items || [],
          prevData.tenantId,
        );
        await db.collection('returns').doc(returnId).update({
          mongoCollectionSyncAt: admin.firestore.FieldValue.serverTimestamp(),
          mongoCollectionSyncStatus: 'synced'
        });
      } catch (mongoSyncError) {
        console.error(
          `Return ${returnId} collected but failed to sync Products stock:`,
          mongoSyncError
        );
      }

      const collectedDateKey =
        toIstDateKeyFromValue(updatePayload.collectedDate) || getTodayIstDateStr();
      await recastOutletClosingBalancesNow(db, prevData.outletId, collectedDateKey);
    }

    // Get updated document
    const updatedDoc = await db.collection('returns').doc(returnId).get();

    res.status(200).json({ 
      message: 'Return status updated successfully',
      data: { id: updatedDoc.id, ...updatedDoc.data() }
    });
  } catch (error) {
    console.error('Error updating return status:', error);
    res.status(500).json({ error: 'Failed to update return status' });
  }
};

// Archive Return Order (soft delete)
export const deleteReturn = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const returnId = req.params.id;
    const returnDoc = await db.collection('returns').doc(returnId).get();
    if (!returnDoc.exists) {
      return res.status(404).json({ error: 'Return order not found' });
    }
    if (denyUnlessTenant(res, returnDoc.data().tenantId, req.tenantId, 'Return order not found')) {
      return;
    }
    await db.collection('returns').doc(returnId).update({
      archived: true,
      archivedAt: new Date(),
    });
    res.status(200).json({ message: 'Return order archived successfully' });
  } catch (error) {
    console.error('Error archiving return order:', error);
    res.status(500).json({ error: 'Failed to archive return order' });
  }
};

// Filter Returns by Status
export const getReturnsByStatus = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const { status } = req.query;

    if (!Object.values(ReturnOrderStatus).includes(status)) {
      return res.status(400).json({ error: 'Invalid return status' });
    }

    const snapshot = await db.collection('returns').where('status', '==', status).get();
    const returns = snapshot.docs
      .map(doc => ({ id: doc.id, ...doc.data() }))
      .filter(returnOrder => !returnOrder.archived)
      .filter((returnOrder) => belongsToTenant(returnOrder.tenantId, req.tenantId));
    res.status(200).json(returns);
  } catch (error) {
    console.error('Error filtering return orders:', error);
    res.status(500).json({ error: 'Failed to filter return orders' });
  }
};

const COLLECTED_RETURN_EDIT_DAYS = 30;

const daysBetweenYmd = (fromYmd, toYmd) => {
  const from = new Date(`${fromYmd}T12:00:00Z`);
  const to = new Date(`${toYmd}T12:00:00Z`);
  return Math.round((to.getTime() - from.getTime()) / (24 * 60 * 60 * 1000));
};

const canEditCollectedReturn = (returnData) => {
  if (returnData.status !== 'collected') return false;
  const collectedDateKey =
    toIstDateKeyFromValue(returnData.collectedDate) ||
    toIstDateKeyFromValue(returnData.updatedAt) ||
    toIstDateKeyFromValue(returnData.createdAt);
  if (!collectedDateKey) return false;
  const ageDays = daysBetweenYmd(collectedDateKey, getTodayIstDateStr());
  return ageDays >= 0 && ageDays <= COLLECTED_RETURN_EDIT_DAYS;
};

// Update Return Order Items (Edit Quantities)
export const updateReturnItems = async (req, res) => {
  try {
    const db = getFirestoreDB();
    const returnId = req.params.id;
    const { items } = req.body; // items: [{ productId, quantity }] or [{ productId, quantity, ...otherFields }]

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ 
        error: 'Invalid request body: items array is required with productId and quantity.' 
      });
    }

    // Get the return order
    const returnDoc = await db.collection('returns').doc(returnId).get();
    if (!returnDoc.exists) {
      return res.status(404).json({ error: 'Return order not found' });
    }
    if (denyUnlessTenant(res, returnDoc.data().tenantId, req.tenantId, 'Return order not found')) {
      return;
    }

    const returnData = returnDoc.data();
    const currentItems = returnData.items || [];
    const isCollectedCorrection = returnData.status === 'collected';

    if (returnData.status === 'processed' || returnData.status === 'cancelled') {
      return res.status(400).json({ 
        error: `Cannot edit items for return order with status: ${returnData.status}` 
      });
    }

    if (isCollectedCorrection && !canEditCollectedReturn(returnData)) {
      return res.status(400).json({
        error: `Collected returns can be corrected only within ${COLLECTED_RETURN_EDIT_DAYS} days of collection.`,
      });
    }

    // Create a map of current items for easy lookup
    const currentItemsMap = new Map();
    currentItems.forEach(item => {
      currentItemsMap.set(item.productId, item);
    });

    // Process updated items and calculate new total
    const updatedItems = [];
    let newTotalAmount = 0;

    for (const updateItem of items) {
      const { productId, quantity } = updateItem;
      
      if (!productId || quantity === undefined || quantity < 0) {
        return res.status(400).json({ 
          error: `Invalid item data: productId and quantity (>= 0) are required for each item.` 
        });
      }

      // Find the current item
      const currentItem = currentItemsMap.get(productId);
      if (!currentItem) {
        return res.status(400).json({ 
          error: `Product with id ${productId} not found in return order.` 
        });
      }

      // If quantity is 0, skip this item (effectively removing it)
      if (quantity === 0) {
        console.log(`Removing item ${productId} from return order ${returnId} due to zero quantity`);
        continue;
      }

      // Update item with new quantity, preserving all other fields including existing discountPercentage
      const updatedItem = {
        ...currentItem,
        quantity: parseFloat(quantity),
      };

      // Always use the existing discountPercentage from the return order
      // Recalculate item total using existing discountPercentage
      if (updatedItem.price) {
        const itemSubtotal = updatedItem.price * updatedItem.quantity;
        
        // Use existing discountPercentage from return order
        const discountPercentage = updatedItem.discountPercentage || 0;
        const discountAmount = itemSubtotal * (discountPercentage / 100);
        updatedItem.discountAmount = discountAmount;
        
        const itemTotal = itemSubtotal - discountAmount;
        updatedItem.total = itemTotal;
        newTotalAmount += itemTotal;
      } else {
        // If no price, recalculate based on quantity change and existing discountPercentage
        const discountPercentage = updatedItem.discountPercentage || 0;
        const quantityRatio = updatedItem.quantity / (currentItem.quantity || 1);
        const baseTotal = (currentItem.total || 0) + (currentItem.discountAmount || 0); // Get original subtotal
        
        // Recalculate with new quantity
        const newSubtotal = baseTotal * quantityRatio;
        const discountAmount = newSubtotal * (discountPercentage / 100);
        const itemTotal = newSubtotal - discountAmount;
        
        updatedItem.discountAmount = discountAmount;
        updatedItem.total = itemTotal;
        newTotalAmount += itemTotal;
      }

      updatedItems.push(updatedItem);
    }

    // Check if all items were removed
    if (updatedItems.length === 0) {
      return res.status(400).json({ 
        error: 'Cannot remove all items from return order. At least one item with quantity > 0 is required.' 
      });
    }

    const updatePayload = {
      items: updatedItems,
      totalAmount: newTotalAmount,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    if (isCollectedCorrection) {
      const previousTotalAmount = parseFloat(returnData.totalAmount || 0);
      updatePayload.corrections = admin.firestore.FieldValue.arrayUnion({
        correctedAt: admin.firestore.Timestamp.now(),
        previousTotalAmount,
        totalAmount: newTotalAmount,
        previousItems: currentItems.map((item) => ({
          productId: item.productId,
          name: item.name || '',
          quantity: item.quantity,
          total: item.total ?? null,
        })),
        items: updatedItems.map((item) => ({
          productId: item.productId,
          name: item.name || '',
          quantity: item.quantity,
          total: item.total ?? null,
        })),
      });
    }

    await db.collection('returns').doc(returnId).update(updatePayload);

    if (isCollectedCorrection) {
      try {
        if (returnData.mongoCollectionSyncStatus === 'synced') {
          await applyCollectedReturnQuantityCorrection(
            returnData.outletId,
            currentItems,
            updatedItems,
            returnData.tenantId,
          );
        } else {
          await subtractCollectedReturnItemsFromOutletProducts(
            returnData.outletId,
            updatedItems,
            returnData.tenantId,
          );
          await db.collection('returns').doc(returnId).update({
            mongoCollectionSyncAt: admin.firestore.FieldValue.serverTimestamp(),
            mongoCollectionSyncStatus: 'synced',
          });
        }
      } catch (stockError) {
        console.error(
          `Return ${returnId} quantity corrected but stock sync failed:`,
          stockError,
        );
      }

      const collectedDateKey =
        toIstDateKeyFromValue(returnData.collectedDate) || getTodayIstDateStr();
      await recastOutletClosingBalancesNow(db, returnData.outletId, collectedDateKey);
    }

    // Fetch and return the updated return order
    const updatedReturnDoc = await db.collection('returns').doc(returnId).get();
    const updatedReturnData = updatedReturnDoc.data();

    res.status(200).json({ 
      message: isCollectedCorrection
        ? 'Collected return corrected and balances recalculated'
        : 'Return order items updated successfully',
      id: updatedReturnDoc.id,
      ...updatedReturnData
    });

  } catch (error) {
    console.error('Error updating return order items:', error);
    if (error.message.includes('not found') || error.message.includes('Invalid') || error.message.includes('Cannot')) {
      return res.status(400).json({ error: error.message });
    }
    res.status(500).json({ error: 'Failed to update return order items' });
  }
};

// Returns Report API
export const getReturnsReport = async (req, res) => {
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

    // Build query - only include collected returns; date range = collectedDate (like deliveredDate on orders)
    let query = db.collection('returns');
    if (outletId) {
      query = query.where('outletId', '==', outletId);
    }
    query = query
      .where('status', '==', 'collected')
      .where('collectedDate', '>=', startTimestamp)
      .where('collectedDate', '<=', endTimestamp)
      .orderBy('collectedDate', 'desc');

    // Get total count for pagination
    const totalSnapshot = await query.get();
    const tenantDocs = totalSnapshot.docs.filter((doc) =>
      belongsToTenant(doc.data().tenantId, req.tenantId)
    );
    const total = tenantDocs.length;
    const totalPages = Math.ceil(total / parseInt(limit));

    const offset = (parseInt(page) - 1) * parseInt(limit);
    const snapshotDocs = tenantDocs.slice(offset, offset + parseInt(limit));

    const returns = snapshotDocs.map(doc => {
      const data = doc.data();
      return {
        id: doc.id,
        returnId: data.returnId,
        outlet: data.outlet,
        status: data.status,
        totalAmount: data.totalAmount,
        createdAt: data.createdAt,
        collectedDate: data.collectedDate ?? null,
      };
    });

    res.status(200).json({
      success: true,
      data: returns,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: total,
        totalPages: totalPages
      }
    });

  } catch (error) {
    console.error('Returns report error:', error);
    res.status(500).json({
      success: false,
      message: 'Failed to generate returns report',
      error: error.message
    });
  }
};

