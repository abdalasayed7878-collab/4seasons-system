'use strict';
// اختبارات الإعادة: قطعة طلعت مش كويسة في المراجعة بتتعمل تاني قبل التسليم.
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../server/config');
const { openDb } = require('../server/db');
const { createDomain } = require('../server/domain');
const { seedCatalog } = require('../server/seed');

let db, d, cashier, customer, svcA, svcB;
test.before(async () => {
  db = openDb(':memory:'); seedCatalog(db); d = createDomain(db, config);
  cashier = (await d.createUser(null, { username: 'cash1', name: 'كاشير', role: 'cashier' })).user;
  customer = d.createCustomer(cashier, { name: 'عميل', phone: '01011112222' });
  [svcA, svcB] = d.getCatalog().services.filter(s => s.pricing === 'fixed' && s.unit === 'piece' && s.min === s.max);
});
// 3 قطع من الأولى + 2 من التانية
const order = () => d.createOrder(cashier, { customerId: customer.id, lines: [{ serviceId: svcA.id, qty: 3 }, { serviceId: svcB.id, qty: 2 }] });

test('إعادة قطعة من طلب جاهز: الطلب يرجع «تحت التنفيذ» ويتعلّم إعادة ومينفعش يتسلّم', () => {
  const o = order();
  d.advanceOrder(cashier, o.id, 'ready');
  const a = d.getOrder(o.id).lines[0];
  const r = d.createRedo(cashier, o.id, { lines: [{ lineId: a.id, qty: 1 }], reason: 'بقعة لسه موجودة' });
  assert.equal(r.status, 'in_progress');
  assert.equal(r.redoOpen, 1);
  assert.equal(r.redos[0].status, 'open');
  assert.throws(() => d.advanceOrder(cashier, o.id, 'ready'), /إعادة/);
  d.completeRedo(cashier, r.redos[0].id);
  const done = d.getOrder(o.id);
  assert.equal(done.redoOpen, 0);
  assert.equal(done.redos[0].status, 'done');
  assert.equal(d.advanceOrder(cashier, o.id, 'ready').status, 'ready');
  assert.equal(d.advanceOrder(cashier, o.id, 'delivered').status, 'delivered');
});

test('الإعادة مفيهاش أي أثر على الأسعار أو المدفوع', () => {
  const o = order();
  const a = o.lines[0];
  const r = d.createRedo(cashier, o.id, { lines: [{ lineId: a.id, qty: 2 }], reason: 'الكي مش كويس' });
  assert.equal(r.total, o.total);
  assert.equal(r.paid, o.paid);
});

test('الكمية ما تزيدش عن اللي في الطلب، والسبب إجباري، وللطلبات المفتوحة فقط', () => {
  const o = order();
  const a = o.lines[0];
  assert.throws(() => d.createRedo(cashier, o.id, { lines: [{ lineId: a.id, qty: 4 }], reason: 'سبب' }), /أكبر من المتاح/);
  assert.throws(() => d.createRedo(cashier, o.id, { lines: [{ lineId: a.id, qty: 1 }] }), /سبب/);
  assert.throws(() => d.createRedo(cashier, o.id, { lines: [], reason: 'سبب' }), /اختر القطع/);
  d.createRedo(cashier, o.id, { lines: [{ lineId: a.id, qty: 2 }], reason: 'سبب أول' });
  assert.throws(() => d.createRedo(cashier, o.id, { lines: [{ lineId: a.id, qty: 2 }], reason: 'سبب تاني' }), /أكبر من المتاح/); // فاضل واحدة بس
  d.createRedo(cashier, o.id, { lines: [{ lineId: a.id, qty: 1 }], reason: 'سبب تاني' });
  d.advanceOrder(cashier, d.createOrder(cashier, { customerId: customer.id, lines: [{ serviceId: svcA.id, qty: 1 }] }).id, 'ready');
  const del = order();
  d.advanceOrder(cashier, del.id, 'ready'); d.advanceOrder(cashier, del.id, 'delivered');
  assert.throws(() => d.createRedo(cashier, del.id, { lines: [{ lineId: del.lines[0].id, qty: 1 }], reason: 'سبب' }), /تحت التنفيذ/);
});

test('فلتر «إعادة» والعدّاد والإحصائيات', () => {
  const o = order();
  d.createRedo(cashier, o.id, { lines: [{ lineId: o.lines[1].id, qty: 1 }], reason: 'ريحة' });
  const list = d.listOrders({ status: 'redo' });
  assert.ok(list.items.length > 0 && list.items.every(x => x.redoOpen > 0));
  assert.ok(d.orderCounts({ q: '' }).redo > 0);
  assert.ok(d.orderCounts({ q: 'عميل' }).redo > 0);
  d.invalidateStats();
  assert.ok(d.getStats().redoOrders > 0);
});

test('إتمام الإعادة مرتين بيترفض، وحذف الطلب بيشيل سجل الإعادة', () => {
  const o = order();
  const r = d.createRedo(cashier, o.id, { lines: [{ lineId: o.lines[0].id, qty: 1 }], reason: 'سبب' });
  d.completeRedo(cashier, r.redos[0].id);
  assert.throws(() => d.completeRedo(cashier, r.redos[0].id), /منتهية/);
  d.createRedo(cashier, o.id, { lines: [{ lineId: o.lines[0].id, qty: 1 }], reason: 'تاني' });
  const boss = { id: cashier.id, username: 'x', permissions: ['*'] };
  d.adminDeleteOrder(boss, o.id);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM order_redos WHERE order_id = ?').get(o.id).n, 0);
});
