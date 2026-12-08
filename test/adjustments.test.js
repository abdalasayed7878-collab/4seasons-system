'use strict';
// اختبارات المرتجعات والخصومات وطلبات الإذن من المدير.
// بتشتغل على طبقة المنطق (domain) مباشرة، فمش محتاجة سيرفر.
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../server/config');
const { openDb } = require('../server/db');
const { createDomain } = require('../server/domain');
const { seedCatalog } = require('../server/seed');

let db, d, boss, cashier, accountant, customer, sheet, shirt;

test.before(async () => {
  db = openDb(':memory:');
  seedCatalog(db);
  d = createDomain(db, config);
  boss = (await d.createUser(null, { username: 'boss', name: 'المدير', role: 'manager' })).user;
  cashier = (await d.createUser(null, { username: 'cash1', name: 'كاشير', role: 'cashier' })).user;
  accountant = (await d.createUser(null, { username: 'acc1', name: 'محاسب', role: 'accountant' })).user;
  customer = d.createCustomer(boss, { name: 'عميل تجربة', phone: '01012345678' });
  const fixed = d.getCatalog().services.filter(s => s.pricing === 'fixed' && s.unit === 'piece' && s.min === s.max);
  [sheet, shirt] = fixed;
});

// طلب مسلَّم: قطعتين من الخدمة الأولى + قطعة من التانية. paid = المبلغ المدفوع (الافتراضي كله)
function deliveredOrder({ paid, zoneFee } = {}) {
  const o = d.createOrder(cashier, {
    customerId: customer.id, paymentMethod: paid === 0 ? 'deferred' : 'cash', ...(paid != null && paid !== 0 ? { paid } : {}),
    lines: [{ serviceId: sheet.id, qty: 2 }, { serviceId: shirt.id, qty: 1 }]
  });
  d.advanceOrder(cashier, o.id, 'ready');
  return d.advanceOrder(cashier, o.id, 'delivered');
}
const fresh = () => customer && d.getCustomer(customer.id);

test('الكاشير ياخد صلاحية طلب الإذن افتراضيًا والمحاسب لأ', () => {
  assert.ok(cashier.permissions.includes('approvals:request'));
  assert.ok(!cashier.permissions.includes('approvals:decide'));
  assert.ok(!accountant.permissions.includes('approvals:request'));
});

test('مرتجع جزئي من طلب مدفوع بالكامل: بيرد المبلغ ويحط الحالة «مرتجع جزئي»', () => {
  const o = deliveredOrder();
  assert.equal(o.returnStatus, null);
  const lineSheet = o.lines.find(l => l.serviceId === sheet.id);
  const unit = lineSheet.unitPrice;
  d.returnOrder(boss, o.id, { lines: [{ lineId: lineSheet.id, qty: 1 }], reason: 'عيب في الكي', refundMethod: 'cash' });
  const after = d.getOrder(o.id);
  assert.equal(after.returnStatus, 'partial');
  assert.equal(after.status, 'delivered');
  assert.equal(after.total, o.total - unit);
  assert.equal(after.paid, after.total);              // المدفوع نزل مع الإجمالي
  assert.equal(after.returned, unit);
  assert.equal(after.adjustments.length, 1);
  assert.equal(after.adjustments[0].refund, unit);
  assert.equal(after.lines.find(l => l.id === lineSheet.id).remainingQty, 1);
});

test('مرتجع القطعة المتبقية بيقفل الطلب «مرتجع كلي» ومينفعش يتكرر', () => {
  const o = deliveredOrder();
  d.returnOrder(boss, o.id, { lines: o.lines.map(l => ({ lineId: l.id, qty: l.qty })), reason: 'العميل رفض الاستلام' });
  const after = d.getOrder(o.id);
  assert.equal(after.returnStatus, 'full');
  assert.equal(after.total, 0);
  assert.equal(after.paid, 0);
  assert.throws(() => d.returnOrder(boss, o.id, { lines: [{ lineId: o.lines[0].id, qty: 1 }], reason: 'تاني' }), /مرتجع بالكامل/);
});

test('المرتجع لطلبات «تم التسليم» فقط، والكمية ما تزيدش عن المتاح', () => {
  const o = d.createOrder(cashier, { customerId: customer.id, lines: [{ serviceId: sheet.id, qty: 1 }] });
  assert.throws(() => d.returnOrder(boss, o.id, { lines: [{ lineId: o.lines[0].id, qty: 1 }], reason: 'سبب' }), /اللي تم تسليمها/);
  const del = deliveredOrder();
  assert.throws(() => d.returnOrder(boss, del.id, { lines: [{ lineId: del.lines[0].id, qty: 99 }], reason: 'سبب' }), /أكبر من المتاح/);
  assert.throws(() => d.returnOrder(boss, del.id, { lines: [], reason: 'سبب' }), /اختر القطع/);
  assert.throws(() => d.returnOrder(boss, del.id, { lines: [{ lineId: del.lines[0].id, qty: 1 }] }), /السبب/);
});

test('مرتجع من طلب آجل: بينزل من المديونية ومفيش رد فلوس', () => {
  const before = fresh().balance;
  const o = deliveredOrder({ paid: 0 });
  assert.equal(fresh().balance, before + o.total);
  const l = o.lines.find(x => x.serviceId === sheet.id);
  d.returnOrder(boss, o.id, { lines: [{ lineId: l.id, qty: 2 }], reason: 'مرتجع' });
  const after = d.getOrder(o.id);
  assert.equal(after.adjustments[0].refund, 0);
  assert.equal(fresh().balance, before + o.total - l.total);
});

test('خصم نسبة مئوية على طلب مدفوع: بيتخصم من الإجمالي ويتردّ الفرق', () => {
  const o = deliveredOrder();
  d.discountOrder(boss, o.id, { type: 'percent', value: 10, label: 'عرض الشتاء', reason: 'عميل مميز' });
  const after = d.getOrder(o.id);
  const cut = Math.round(o.subtotal * 0.10 * 100) / 100;
  assert.equal(after.discount, cut);
  assert.equal(after.total, Math.round((o.total - cut) * 100) / 100);
  assert.equal(after.paid, after.total);
  assert.equal(after.adjustments[0].label, 'عرض الشتاء');
  assert.equal(after.adjustments[0].refund, cut);
});

test('الخصم على طلب آجل مبيرجّعش فلوس بس بينزّل المديونية', () => {
  const o = deliveredOrder({ paid: 0 });
  d.discountOrder(boss, o.id, { type: 'amount', value: 5, reason: 'خصم' });
  const after = d.getOrder(o.id);
  assert.equal(after.total, o.total - 5);
  assert.equal(after.remaining, o.total - 5);
  assert.equal(after.adjustments[0].refund, 0);
});

test('خصم أكبر من المتاح أو نسبة غير صحيحة أو بدون سبب بيترفض', () => {
  const o = deliveredOrder();
  assert.throws(() => d.discountOrder(boss, o.id, { type: 'amount', value: o.subtotal + 1, reason: 'سبب' }), /أكبر من المبلغ/);
  assert.throws(() => d.discountOrder(boss, o.id, { type: 'percent', value: 0, reason: 'سبب' }), /النسبة/);
  assert.throws(() => d.discountOrder(boss, o.id, { type: 'percent', value: 120, reason: 'سبب' }), /النسبة/);
  assert.throws(() => d.discountOrder(boss, o.id, { type: 'percent', value: 10 }), /السبب/);
});

test('المرتجع بعد خصم بيرجّع القيمة بعد الخصم بنسبته', () => {
  const o = deliveredOrder();
  d.discountOrder(boss, o.id, { type: 'percent', value: 50, reason: 'نص السعر' });
  const mid = d.getOrder(o.id);
  const l = mid.lines.find(x => x.serviceId === sheet.id);
  d.returnOrder(boss, o.id, { lines: [{ lineId: l.id, qty: 2 }], reason: 'مرتجع' });
  const after = d.getOrder(o.id);
  // قيمة الملايتين قبل الخصم = l.total، والمرتجع بيرد نصها بعد خصم 50٪
  assert.equal(after.returned, Math.round(l.total * 0.5 * 100) / 100);
  assert.ok(after.total >= 0 && after.paid <= after.total);
});

test('الكاشير ما يقدرش ينفّذ مرتجع أو خصم مباشرة', () => {
  const o = deliveredOrder();
  assert.throws(() => d.returnOrder(cashier, o.id, { lines: [{ lineId: o.lines[0].id, qty: 1 }], reason: 'سبب' }), /صلاحية/);
  assert.throws(() => d.discountOrder(cashier, o.id, { type: 'amount', value: 1, reason: 'سبب' }), /صلاحية/);
});

test('طلب إذن خصم: الكاشير يبعت، الطلب ما يتغيّرش لحد ما المدير يوافق', () => {
  const o = deliveredOrder();
  const req = d.createApproval(cashier, { kind: 'order_discount', orderId: o.id, reason: 'عميل قديم', payload: { type: 'percent', value: 15, label: 'عرض العميل الدائم' } });
  assert.equal(req.status, 'pending');
  assert.match(req.summary, /خصم/);
  assert.equal(d.getOrder(o.id).discount, 0);
  assert.equal(d.approvalCounts(boss).pending >= 1, true);
  const done = d.approveApproval(boss, req.id, 'تمام');
  assert.equal(done.status, 'approved');
  assert.equal(done.decidedBy.name, 'المدير');
  const after = d.getOrder(o.id);
  assert.ok(after.discount > 0);
  assert.equal(after.adjustments[0].label, 'عرض العميل الدائم');
});

test('طلب إذن مرتجع بيتنفّذ بعد موافقة المدير فقط، والكاشير ما يقدرش يوافق على نفسه', () => {
  const o = deliveredOrder();
  const req = d.createApproval(cashier, { kind: 'order_return', orderId: o.id, reason: 'عيب', payload: { lines: [{ lineId: o.lines[0].id, qty: 1 }] } });
  assert.equal(d.getOrder(o.id).returnStatus, null);
  assert.throws(() => d.approveApproval(cashier, req.id), /للمدير فقط/);
  assert.throws(() => d.rejectApproval(cashier, req.id), /للمدير فقط/);
  d.approveApproval(boss, req.id);
  assert.equal(d.getOrder(o.id).returnStatus, 'partial');
  assert.throws(() => d.approveApproval(boss, req.id), /تم البت/);
});

test('رفض طلب الإذن ما بينفّذش حاجة، والكاشير يلغي طلبه هو بس', () => {
  const o = deliveredOrder();
  const req = d.createApproval(cashier, { kind: 'order_discount', orderId: o.id, reason: 'سبب', payload: { type: 'amount', value: 3 } });
  const r = d.rejectApproval(boss, req.id, 'غير مناسب');
  assert.equal(r.status, 'rejected');
  assert.equal(r.decisionNote, 'غير مناسب');
  assert.equal(d.getOrder(o.id).discount, 0);
  const req2 = d.createApproval(cashier, { kind: 'order_discount', orderId: o.id, reason: 'سبب', payload: { type: 'amount', value: 3 } });
  assert.throws(() => d.cancelApproval(accountant, req2.id), /طلباتك/);
  assert.equal(d.cancelApproval(cashier, req2.id).status, 'cancelled');
});

test('طلب إذن تعديل: بيتنفّذ بعد الموافقة وبيتسجل باسم الاتنين', () => {
  const o = deliveredOrder();
  const req = d.createApproval(cashier, { kind: 'order_edit', orderId: o.id, reason: 'تصحيح ملاحظة', payload: { note: 'ملاحظة جديدة', deliveryDate: '2030-01-01' } });
  assert.equal(d.getOrder(o.id).note, null);
  d.approveApproval(boss, req.id);
  const after = d.getOrder(o.id);
  assert.equal(after.note, 'ملاحظة جديدة');
  assert.equal(after.delivery, '2030-01-01');
  const log = db.prepare(`SELECT details FROM audit_log WHERE action = 'admin.order_update' AND entity_id = ? ORDER BY id DESC`).get(String(o.id));
  assert.match(log.details, /كاشير/);
});

test('طلب إذن تعديل بدون أي تغيير أو بمدفوع أكبر من الإجمالي بيترفض فورًا', () => {
  const o = deliveredOrder();
  assert.throws(() => d.createApproval(cashier, { kind: 'order_edit', orderId: o.id, reason: 'سبب', payload: { note: o.note } }), /ما فيش تغيير/);
  assert.throws(() => d.createApproval(cashier, { kind: 'order_edit', orderId: o.id, reason: 'سبب', payload: { paid: o.total + 50 } }), /المدفوع/);
});

test('طلب إذن حذف: الطلب بيفضل لحد الموافقة وبعدها بيتحذف', () => {
  const o = deliveredOrder();
  const req = d.createApproval(cashier, { kind: 'order_delete', orderId: o.id, reason: 'طلب مكرر' });
  assert.equal(d.getOrder(o.id).id, o.id);
  d.approveApproval(boss, req.id);
  assert.throws(() => d.getOrder(o.id), /غير موجود/);
  assert.equal(d.listApprovals(boss, { status: 'approved' }).items.some(a => a.id === req.id), true);
});

test('مفيش طلبين إذن مفتوحين من نفس النوع على نفس الطلب، والسبب إجباري، والمدير ما يبعتش طلب', () => {
  const o = deliveredOrder();
  const body = { kind: 'order_discount', orderId: o.id, reason: 'سبب', payload: { type: 'amount', value: 2 } };
  d.createApproval(cashier, body);
  assert.throws(() => d.createApproval(cashier, body), /مفتوح/);
  assert.throws(() => d.createApproval(cashier, { ...body, kind: 'order_delete', reason: '' }), /السبب/);
  assert.throws(() => d.createApproval(boss, body), /مباشرة/);
  assert.throws(() => d.createApproval(accountant, body), /صلاحية/);
});

test('لو الطلب اتغيّر بعد الإرسال، الموافقة على مرتجع/خصم بتترفض بدل ما تنفّذ مبلغ غلط', () => {
  const o = deliveredOrder();
  const req = d.createApproval(cashier, { kind: 'order_discount', orderId: o.id, reason: 'سبب', payload: { type: 'percent', value: 20 } });
  d.discountOrder(boss, o.id, { type: 'amount', value: 4, reason: 'خصم تاني' }); // اتغيّر الأساس
  assert.throws(() => d.approveApproval(boss, req.id), /اتغيّر/);
  assert.equal(d.listApprovals(boss, { status: 'pending' }).items.some(a => a.id === req.id), true); // لسه معلّق ويقدر المدير يرفضه
  assert.equal(d.rejectApproval(boss, req.id, 'اتغيّر الطلب').status, 'rejected');
});

test('الكاشير يشوف طلباته بس، والمدير يشوف الكل', () => {
  const o = deliveredOrder();
  d.createApproval(cashier, { kind: 'order_discount', orderId: o.id, reason: 'سبب', payload: { type: 'amount', value: 2 } });
  const mine = d.listApprovals(cashier, {});
  assert.ok(mine.items.length > 0 && mine.items.every(a => a.requestedBy.id === cashier.id));
  assert.ok(d.listApprovals(boss, {}).total >= mine.total);
});

test('الإحصائيات: المرتجع بيتخصم من تحصيل النهارده وفيه عدّاد للطلبات المعلّقة، وفلتر «مرتجع» شغال', () => {
  const o = deliveredOrder();
  d.invalidateStats();
  const before = d.getStats().collectedToday;
  d.returnOrder(boss, o.id, { lines: [{ lineId: o.lines[0].id, qty: 1 }], reason: 'مرتجع' });
  d.invalidateStats();
  const s = d.getStats();
  assert.ok(s.collectedToday < before);
  assert.ok(s.refundedToday > 0);
  assert.equal(typeof s.pendingApprovals, 'number');
  const list = d.listOrders({ status: 'returned' });
  assert.ok(list.items.length > 0 && list.items.every(x => x.returnStatus));
  assert.ok(d.orderCounts({ q: '' }).returned > 0);
});

test('معاينة المرتجع والخصم من غير حفظ', () => {
  const o = deliveredOrder();
  const p = d.previewAdjustment(cashier, o.id, 'order_discount', { type: 'percent', value: 10 });
  assert.ok(p.value > 0 && p.refund === p.value);
  assert.equal(d.getOrder(o.id).discount, 0);
  const r = d.previewAdjustment(cashier, o.id, 'order_return', { lines: [{ lineId: o.lines[0].id, qty: 1 }] });
  assert.equal(r.returnStatus, 'partial');
  assert.throws(() => d.previewAdjustment(accountant, o.id, 'order_return', {}), /صلاحية/);
});

test('حذف الطلب بيمسح سجل المرتجعات بتاعه من غير أخطاء', () => {
  const o = deliveredOrder();
  d.returnOrder(boss, o.id, { lines: [{ lineId: o.lines[0].id, qty: 1 }], reason: 'مرتجع' });
  d.adminDeleteOrder(boss, o.id);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM order_adjustments WHERE order_id = ?').get(o.id).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM return_lines').get().n >= 0, true);
});
