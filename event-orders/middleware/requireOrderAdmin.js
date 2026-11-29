import { getFirestoreDB } from '../../util/firebase.js';
import { belongsToTenant } from '../../util/tenantMiddleware.js';

/** Attach the caller when the admin app sends X-User-Id. A missing header does not block the request. */
export async function requireOrderAdmin(req, res, next) {
  try {
    const userId = String(req.headers['x-user-id'] || '').trim();
    if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(userId)) return next();

    const db = getFirestoreDB();
    let doc = await db.collection('users').doc(userId).get();
    if (!doc.exists) {
      const snap = await db.collection('users').where('userId', '==', userId).limit(1).get();
      doc = snap.empty ? null : snap.docs[0];
    }
    if (!doc || !doc.exists) return next();

    const data = doc.data() || {};
    if (!belongsToTenant(data.tenantId, req.tenantId)) return next();

    req.adminUser = {
      userId: doc.id,
      name: data.name || data.phoneNumber || doc.id,
      phoneNumber: data.phoneNumber || '',
      userProfile: data.userProfile,
    };
    next();
  } catch (err) {
    console.error('Event order user lookup failed:', err);
    next();
  }
}
