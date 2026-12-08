'use strict';
/* =====================================================================
   المرتجعات والخصومات وطلبات الإذن من المدير.

   - المدير ينفّذ مباشرة (تعديل / حذف / مرتجع / خصم).
   - الكاشير (أو أي موظف معه صلاحية approvals:request) بيبعت «طلب إذن»، والمدير بس هو اللي يوافق أو يرفض.
     عند الموافقة بيتنفّذ الإجراء، وبيتسجل في سجل العمليات باسم الاتنين.
   - كل المبالغ بتتحسب على السيرفر، والطلب بيتراجع عليه وقت الموافقة (لو المبالغ اتغيّرت الموافقة بتترفض بخطأ).
   ===================================================================== */
const { tx } = require('./db');
const U = require('./util');
const A = require('./auth');

const KIND_LABEL = { order_edit: 'تعديل طلب', order_delete: 'حذف طلب', order_return: 'مرتجع', order_discount: 'خصم / عرض' };
const KINDS = Object.keys(KIND_LABEL);
const REFUND_METHODS = ['cash', 'vodafone_cash', 'instapay'];
const EDIT_FIELDS = ['status', 'total', 'paid', 'deliveryDate', 'note'];
const STATUS_LABEL = { pending_pricing: 'بانتظار القياس', in_progress: 'تحت التنفيذ', ready: 'جاهز للتسليم', delivered: 'تم التسليم', cancelled: 'ملغي' };
const EPS = 1e-9;
const c2p = U.fromCents;
const fmtNum = new Intl.NumberFormat('ar-EG', { maximumFractionDigits: 2 });
const egp = cents => `${fmtNum.format(c2p(cents))} ج.م`;
const qtyText = n => fmtNum.format(n);

function createAdjustments(db, { audit, parseOrderEdit, adminUpdateOrder, adminDeleteOrder, invalidateStats }) {
  const q = sql => db.prepare(sql);
  const isManager = actor => A.can(actor, 'admin:edit');

  function requireOrder(id) {
    const o = q('SELECT * FROM orders WHERE id = ?').get(id);
    if (!o) throw U.httpError(404, 'not_found', 'الطلب غير موجود.');
    return o;
  }

  const reasonOf = input => U.str(input.reason, { field: 'السبب', min: 3, max: 300, required: true });

  function refundMethodOf(input, refund) {
    if (refund <= 0) return null;
    return U.pick(input.refundMethod ?? 'cash', REFUND_METHODS, 'طريقة رد المبلغ');
  }

  /* ---------------- مرتجع ---------------- */
  // يرجّع خطة التنفيذ بدون ما يكتب أي حاجة في القاعدة
  function planReturn(o, input) {
    if (o.status !== 'delivered') throw U.httpError(409, 'bad_state', 'المرتجع متاح للطلبات اللي تم تسليمها فقط.');
    if (o.return_status === 'full') throw U.httpError(409, 'already_returned', 'هذا الطلب مرتجع بالكامل بالفعل.');
    const reason = reasonOf(input);

    const lines = q('SELECT * FROM order_lines WHERE order_id = ? ORDER BY position, id').all(o.id);
    const done = new Map(q(`SELECT rl.order_line_id AS id, SUM(rl.qty) AS qty, SUM(rl.value_cents) AS value
      FROM return_lines rl JOIN order_adjustments a ON a.id = rl.adjustment_id WHERE a.order_id = ? GROUP BY rl.order_line_id`).all(o.id)
      .map(r => [r.id, r]));
    const remainingQty = l => l.qty - (done.get(l.id)?.qty ?? 0);
    const remainingValue = l => (l.line_total_cents ?? 0) - (done.get(l.id)?.value ?? 0);

    if (!Array.isArray(input.lines) || !input.lines.length) throw U.invalid('اختر القطع المرتجعة.', 'lines');
    const picked = new Map();
    for (const raw of input.lines) {
      const lineId = U.int(raw?.lineId, { field: 'البند', min: 1, required: true });
      const line = lines.find(l => l.id === lineId);
      if (!line) throw U.invalid('بند غير موجود في هذا الطلب.', 'lines');
      if (picked.has(lineId)) throw U.invalid('بند مكرر.', 'lines');
      const qty = Number(raw.qty);
      const step = line.unit === 'meter' ? 0.5 : 1;
      if (!Number.isFinite(qty) || qty <= 0 || Math.abs(qty / step - Math.round(qty / step)) > 1e-9) throw U.invalid(`كمية غير صحيحة للبند «${line.name}».`, 'lines');
      if (qty > remainingQty(line) + EPS) throw U.invalid(`الكمية المرتجعة من «${line.name}» أكبر من المتاح للإرجاع (${qtyText(Math.max(0, remainingQty(line)))}).`, 'lines');
      const rest = remainingValue(line);
      const rawValue = qty >= remainingQty(line) - EPS ? rest : Math.min(rest, Math.round((line.line_total_cents ?? 0) * qty / line.qty));
      picked.set(lineId, { lineId, name: line.name, qty, raw: Math.max(0, rawValue) });
    }
    const items = [...picked.values()];
    const sumRaw = items.reduce((s, i) => s + i.raw, 0);
    const allDone = lines.every(l => remainingQty(l) - (picked.get(l.id)?.qty ?? 0) <= EPS);

    let feeBack = 0;
    if (input.refundDeliveryFee) {
      if (!allDone) throw U.invalid('رسوم التوصيل بترجع مع المرتجع الكامل بس.', 'refundDeliveryFee');
      feeBack = o.delivery_fee_cents;
    }

    // لو على الطلب خصم، المرتجع بيرجّع القيمة بعد الخصم (بنسبة الخصم)
    const netBase = Math.max(0, o.subtotal_cents - o.discount_cents);
    const rawForSubtotal = allDone ? o.subtotal_cents : Math.min(sumRaw, o.subtotal_cents);
    const scaled = allDone ? netBase : (o.subtotal_cents > 0 ? Math.round(rawForSubtotal * netBase / o.subtotal_cents) : 0);
    const discountReduction = Math.min(o.discount_cents, Math.max(0, rawForSubtotal - scaled));

    const value = Math.min(o.total_cents, scaled + feeBack);
    const newTotal = o.total_cents - value;
    const refund = Math.max(0, o.paid_cents - newTotal);
    const method = refundMethodOf(input, refund);
    return {
      kind: 'order_return', order: o, items, allDone, reason,
      value, newTotal, newPaid: o.paid_cents - refund, refund, method,
      newSubtotal: Math.max(0, o.subtotal_cents - rawForSubtotal), newDiscount: o.discount_cents - discountReduction,
      newFee: o.delivery_fee_cents - feeBack, returnStatus: allDone ? 'full' : 'partial',
      payload: {
        lines: items.map(i => ({ lineId: i.lineId, qty: i.qty })), refundDeliveryFee: !!feeBack,
        refundMethod: method, reason, expect: { value, refund }
      }
    };
  }

  function returnSummary(p) {
    const parts = [`مرتجع ${p.allDone ? 'كامل' : 'جزئي'}: ${p.items.map(i => `${qtyText(i.qty)} × ${i.name}`).join('، ')}`,
      `قيمة المرتجع ${egp(p.value)}`];
    if (p.refund > 0) parts.push(`يُرد للعميل ${egp(p.refund)}`);
    return parts.join(' · ');
  }

  function execReturn(actor, id, input, meta) {
    return tx(db, () => {
      const o = requireOrder(id);
      const p = planReturn(o, input);
      if (meta?.expect && (meta.expect.value !== p.value || meta.expect.refund !== p.refund)) {
        throw U.httpError(409, 'changed', 'الطلب اتغيّر بعد إرسال طلب الإذن. ارفض الطلب واطلب من جديد.');
      }
      const now = U.nowIso(), today = U.todayStr();
      const adj = Number(q(`INSERT INTO order_adjustments (order_id,customer_id,kind,value_cents,refund_cents,refund_method,reason,requested_by,approved_by,created_date,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(o.id, o.customer_id, 'return', p.value, p.refund, p.method, p.reason, meta?.requestedBy ?? actor.id, actor.id, today, now).lastInsertRowid);
      const ins = q('INSERT INTO return_lines (adjustment_id,order_line_id,name,qty,value_cents) VALUES (?,?,?,?,?)');
      for (const i of p.items) ins.run(adj, i.lineId, i.name, i.qty, i.raw);
      q(`UPDATE orders SET total_cents = ?, subtotal_cents = ?, discount_cents = ?, delivery_fee_cents = ?, paid_cents = ?,
         returned_cents = returned_cents + ?, return_status = ?, updated_at = ? WHERE id = ?`)
        .run(p.newTotal, p.newSubtotal, p.newDiscount, p.newFee, p.newPaid, p.value, p.returnStatus, now, o.id);
      q('INSERT INTO order_events (order_id,from_status,to_status,user_id,note,created_at) VALUES (?,?,?,?,?,?)')
        .run(o.id, o.status, o.status, actor.id, `مرتجع ${p.allDone ? 'كامل' : 'جزئي'} — ${p.reason}`.slice(0, 200), now);
      audit(actor, 'order.return', 'order', o.id, {
        code: o.code, adjustmentId: adj, value: c2p(p.value), refund: c2p(p.refund), method: p.method, status: p.returnStatus, reason: p.reason,
        items: p.items.map(i => ({ name: i.name, qty: i.qty })), ...(meta?.audit || {})
      });
      return p;
    });
  }

  /* ---------------- خصم / عرض ---------------- */
  function planDiscount(o, input) {
    if (o.status === 'cancelled' || o.status === 'pending_pricing') throw U.httpError(409, 'bad_state', 'الخصم متاح بعد التسعير وللطلبات غير الملغية.');
    if (o.return_status === 'full') throw U.httpError(409, 'already_returned', 'هذا الطلب مرتجع بالكامل.');
    const reason = reasonOf(input);
    const label = U.str(input.label, { field: 'اسم العرض', max: 80 });
    const base = o.subtotal_cents - o.discount_cents;
    if (base <= 0) throw U.httpError(409, 'nothing_to_discount', 'لا يوجد مبلغ يمكن خصمه من هذا الطلب.');
    const type = U.pick(input.type, ['percent', 'amount'], 'نوع الخصم');
    let amount;
    if (type === 'percent') {
      const pct = Number(input.value);
      if (!Number.isFinite(pct) || pct <= 0 || pct > 100) throw U.invalid('النسبة لازم تكون بين 0 و100.', 'value');
      amount = pct === 100 ? base : Math.round(base * pct / 100);
    } else {
      amount = U.money(input.value, { field: 'قيمة الخصم', required: true });
    }
    if (!(amount > 0)) throw U.invalid('قيمة الخصم لازم تكون أكبر من صفر.', 'value');
    if (amount > base) throw U.invalid(`الخصم أكبر من المبلغ القابل للخصم (${egp(base)}).`, 'value');
    const newTotal = o.total_cents - amount;
    const refund = Math.max(0, o.paid_cents - newTotal);
    const method = refundMethodOf(input, refund);
    return {
      kind: 'order_discount', order: o, type, amount, label, reason, newTotal, newPaid: o.paid_cents - refund, refund, method,
      payload: { type, value: type === 'percent' ? Number(input.value) : c2p(amount), label, refundMethod: method, reason, expect: { value: amount, refund } }
    };
  }

  function discountSummary(p) {
    const what = p.type === 'percent' ? `خصم ${fmtNum.format(p.payload.value)}٪ (${egp(p.amount)})` : `خصم ${egp(p.amount)}`;
    const parts = [p.label ? `${p.label} — ${what}` : what, `الإجمالي بعد الخصم ${egp(p.newTotal)}`];
    if (p.refund > 0) parts.push(`يُرد للعميل ${egp(p.refund)}`);
    return parts.join(' · ');
  }

  function execDiscount(actor, id, input, meta) {
    return tx(db, () => {
      const o = requireOrder(id);
      const p = planDiscount(o, input);
      if (meta?.expect && (meta.expect.value !== p.amount || meta.expect.refund !== p.refund)) {
        throw U.httpError(409, 'changed', 'الطلب اتغيّر بعد إرسال طلب الإذن. ارفض الطلب واطلب من جديد.');
      }
      const now = U.nowIso(), today = U.todayStr();
      const adj = Number(q(`INSERT INTO order_adjustments (order_id,customer_id,kind,value_cents,refund_cents,refund_method,label,reason,requested_by,approved_by,created_date,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(o.id, o.customer_id, 'discount', p.amount, p.refund, p.method, p.label, p.reason, meta?.requestedBy ?? actor.id, actor.id, today, now).lastInsertRowid);
      q('UPDATE orders SET total_cents = ?, discount_cents = discount_cents + ?, paid_cents = ?, updated_at = ? WHERE id = ?')
        .run(p.newTotal, p.amount, p.newPaid, now, o.id);
      q('INSERT INTO order_events (order_id,from_status,to_status,user_id,note,created_at) VALUES (?,?,?,?,?,?)')
        .run(o.id, o.status, o.status, actor.id, `خصم ${egp(p.amount)}${p.label ? ' — ' + p.label : ''}`.slice(0, 200), now);
      audit(actor, 'order.discount', 'order', o.id, {
        code: o.code, adjustmentId: adj, amount: c2p(p.amount), type: p.type, label: p.label, refund: c2p(p.refund), method: p.method, reason: p.reason, ...(meta?.audit || {})
      });
      return p;
    });
  }

  /* ---------------- تعديل ---------------- */
  function planEdit(o, input) {
    const reason = reasonOf(input);
    const changes = {};
    for (const k of EDIT_FIELDS) if (input[k] !== undefined) changes[k] = input[k];
    const parsed = parseOrderEdit(o, changes); // يتحقق من كل القيم بنفس قواعد تحكم المدير
    const payload = {}, lines = [];
    if (changes.status !== undefined && parsed.status !== o.status) { payload.status = parsed.status; lines.push(`الحالة: ${STATUS_LABEL[o.status]} ← ${STATUS_LABEL[parsed.status]}`); }
    if (changes.total !== undefined && parsed.total !== o.total_cents) { payload.total = c2p(parsed.total); lines.push(`الإجمالي: ${egp(o.total_cents)} ← ${egp(parsed.total)}`); }
    if (changes.paid !== undefined && parsed.paid !== o.paid_cents) { payload.paid = c2p(parsed.paid); lines.push(`المدفوع: ${egp(o.paid_cents)} ← ${egp(parsed.paid)}`); }
    if (changes.deliveryDate !== undefined && parsed.deliveryDate !== o.delivery_date) { payload.deliveryDate = parsed.deliveryDate; lines.push(`موعد التسليم: ${o.delivery_date || '—'} ← ${parsed.deliveryDate || '—'}`); }
    if (changes.note !== undefined && parsed.note !== o.note) { payload.note = parsed.note ?? ''; lines.push('تعديل الملاحظة'); }
    if (!lines.length) throw U.invalid('ما فيش تغيير في بيانات الطلب.', 'status');
    return { kind: 'order_edit', order: o, reason, lines, payload: { ...payload, reason } };
  }

  /* ---------------- إجراءات المدير المباشرة ---------------- */
  function directGuard(actor) {
    if (!isManager(actor)) throw U.httpError(403, 'forbidden', 'ليست لديك صلاحية لهذا الإجراء.');
  }
  function returnOrder(actor, id, input) {
    directGuard(actor);
    execReturn(actor, id, input || {});
    invalidateStats();
  }
  function discountOrder(actor, id, input) {
    directGuard(actor);
    execDiscount(actor, id, input || {});
    invalidateStats();
  }

  // معاينة بدون حفظ (لشاشات المرتجع والخصم): تُظهر المبلغ والرد قبل الإرسال
  function previewAdjustment(actor, id, kind, input) {
    if (!isManager(actor) && !A.can(actor, 'approvals:request')) throw U.httpError(403, 'forbidden', 'ليست لديك صلاحية لهذا الإجراء.');
    const o = requireOrder(id);
    const loose = { ...(input || {}), reason: (input && input.reason) || 'معاينة' };
    if (kind === 'order_return') { const p = planReturn(o, loose); return { value: c2p(p.value), refund: c2p(p.refund), newTotal: c2p(p.newTotal), returnStatus: p.returnStatus, summary: returnSummary(p) }; }
    if (kind === 'order_discount') { const p = planDiscount(o, loose); return { value: c2p(p.amount), refund: c2p(p.refund), newTotal: c2p(p.newTotal), summary: discountSummary(p) }; }
    throw U.invalid('نوع المعاينة غير مدعوم.', 'kind');
  }

  /* ---------------- طلبات الإذن ---------------- */
  const approvalRow = `SELECT a.*, ru.name AS requester_name, du.name AS decider_name
    FROM approvals a JOIN users ru ON ru.id = a.requested_by LEFT JOIN users du ON du.id = a.decided_by`;
  const approvalOut = a => ({
    id: a.id, kind: a.kind, kindLabel: KIND_LABEL[a.kind], orderId: a.order_id, orderCode: a.order_code, customer: a.customer_name,
    summary: a.summary, reason: a.reason, status: a.status, details: JSON.parse(a.payload),
    requestedBy: { id: a.requested_by, name: a.requester_name }, requestedAt: a.requested_at,
    decidedBy: a.decided_by ? { id: a.decided_by, name: a.decider_name } : null, decidedAt: a.decided_at, decisionNote: a.decision_note
  });
  const getApproval = id => {
    const a = q(`${approvalRow} WHERE a.id = ?`).get(id);
    if (!a) throw U.httpError(404, 'not_found', 'طلب الإذن غير موجود.');
    return a;
  };

  function createApproval(actor, input) {
    if (!A.can(actor, 'approvals:request')) throw U.httpError(403, 'forbidden', 'ليست لديك صلاحية لهذا الإجراء.');
    if (isManager(actor)) throw U.httpError(409, 'manager_direct', 'المدير ينفّذ الإجراء مباشرة بدون طلب إذن.');
    const kind = U.pick(input.kind, KINDS, 'نوع الطلب');
    const orderId = U.int(input.orderId, { field: 'الطلب', min: 1, required: true });
    const o = requireOrder(orderId);
    const body = { ...(input.payload || {}), reason: input.reason ?? input.payload?.reason };
    let plan, summary;
    if (kind === 'order_edit') { plan = planEdit(o, body); summary = plan.lines.join(' · '); }
    else if (kind === 'order_delete') {
      plan = { payload: { reason: reasonOf(body) } };
      summary = `حذف الطلب ${o.code} نهائيًا مع مدفوعاته (${egp(o.total_cents)})`;
    } else if (kind === 'order_return') { plan = planReturn(o, body); summary = returnSummary(plan); }
    else { plan = planDiscount(o, body); summary = discountSummary(plan); }

    if (q(`SELECT 1 FROM approvals WHERE order_id = ? AND kind = ? AND status = 'pending'`).get(o.id, kind)) {
      throw U.httpError(409, 'duplicate_pending', 'فيه طلب إذن مفتوح من نفس النوع على هذا الطلب بانتظار المدير.');
    }
    const customer = q('SELECT name FROM customers WHERE id = ?').get(o.customer_id);
    const now = U.nowIso();
    const r = q(`INSERT INTO approvals (kind,order_id,order_code,customer_name,payload,summary,reason,requested_by,requested_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(kind, o.id, o.code, customer?.name ?? null, JSON.stringify(plan.payload), summary.slice(0, 600), plan.payload.reason, actor.id, now);
    audit(actor, 'approval.create', 'approval', r.lastInsertRowid, { kind, orderCode: o.code, summary });
    return approvalOut(getApproval(Number(r.lastInsertRowid)));
  }

  function listApprovals(actor, { status, page = 1, pageSize = 25 } = {}) {
    const mine = !isManager(actor);
    if (mine && !A.can(actor, 'approvals:request')) throw U.httpError(403, 'forbidden', 'ليست لديك صلاحية لهذا الإجراء.');
    pageSize = Math.min(Math.max(+pageSize || 25, 1), 100);
    page = Math.max(+page || 1, 1);
    const where = [], params = [];
    if (mine) { where.push('a.requested_by = ?'); params.push(actor.id); }
    if (status) { where.push('a.status = ?'); params.push(U.pick(status, ['pending', 'approved', 'rejected', 'cancelled'], 'الحالة')); }
    const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const total = q(`SELECT COUNT(*) n FROM approvals a ${w}`).get(...params).n;
    // المعلّقة أولًا ثم الأحدث
    const rows = q(`${approvalRow} ${w} ORDER BY (a.status = 'pending') DESC, a.id DESC LIMIT ? OFFSET ?`).all(...params, pageSize, (page - 1) * pageSize);
    return { items: rows.map(approvalOut), total, page, pageSize };
  }

  function approvalCounts(actor) {
    const mine = !isManager(actor);
    const pending = mine
      ? q(`SELECT COUNT(*) n FROM approvals WHERE status = 'pending' AND requested_by = ?`).get(actor.id).n
      : q(`SELECT COUNT(*) n FROM approvals WHERE status = 'pending'`).get().n;
    return { pending };
  }

  function approveApproval(actor, id, note) {
    if (!isManager(actor)) throw U.httpError(403, 'forbidden', 'الموافقة للمدير فقط.');
    const a = getApproval(id);
    if (a.status !== 'pending') throw U.httpError(409, 'already_decided', 'تم البت في هذا الطلب بالفعل.');
    if (!a.order_id) throw U.httpError(404, 'not_found', 'الطلب لم يعد موجودًا. ارفض طلب الإذن.');
    const payload = JSON.parse(a.payload);
    const meta = { requestedBy: a.requested_by, expect: payload.expect, audit: { approvalId: a.id, requestedBy: a.requester_name } };
    const auditMeta = { approvalId: a.id, requestedBy: a.requester_name, reason: payload.reason };
    if (a.kind === 'order_edit') { const { reason, ...fields } = payload; adminUpdateOrder(actor, a.order_id, fields, auditMeta); }
    else if (a.kind === 'order_delete') adminDeleteOrder(actor, a.order_id, auditMeta);
    else if (a.kind === 'order_return') execReturn(actor, a.order_id, payload, meta);
    else execDiscount(actor, a.order_id, payload, meta);
    const cleanNote = U.str(note, { field: 'ملاحظة المدير', max: 300 });
    q(`UPDATE approvals SET status = 'approved', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?`).run(actor.id, U.nowIso(), cleanNote, id);
    audit(actor, 'approval.approve', 'approval', id, { kind: a.kind, orderCode: a.order_code, requestedBy: a.requester_name });
    invalidateStats();
    return approvalOut(getApproval(id));
  }

  function rejectApproval(actor, id, note) {
    if (!isManager(actor)) throw U.httpError(403, 'forbidden', 'الرفض للمدير فقط.');
    const a = getApproval(id);
    if (a.status !== 'pending') throw U.httpError(409, 'already_decided', 'تم البت في هذا الطلب بالفعل.');
    const cleanNote = U.str(note, { field: 'سبب الرفض', max: 300 });
    q(`UPDATE approvals SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?`).run(actor.id, U.nowIso(), cleanNote, id);
    audit(actor, 'approval.reject', 'approval', id, { kind: a.kind, orderCode: a.order_code, requestedBy: a.requester_name, note: cleanNote });
    invalidateStats();
    return approvalOut(getApproval(id));
  }

  function cancelApproval(actor, id) {
    const a = getApproval(id);
    if (a.requested_by !== actor.id) throw U.httpError(403, 'forbidden', 'تقدر تلغي طلباتك أنت بس.');
    if (a.status !== 'pending') throw U.httpError(409, 'already_decided', 'تم البت في هذا الطلب بالفعل.');
    q(`UPDATE approvals SET status = 'cancelled', decided_by = ?, decided_at = ? WHERE id = ?`).run(actor.id, U.nowIso(), id);
    audit(actor, 'approval.cancel', 'approval', id, { kind: a.kind, orderCode: a.order_code });
    invalidateStats();
    return approvalOut(getApproval(id));
  }

  // سجل المرتجعات والخصومات على طلب (للفاتورة)
  function listOrderAdjustments(orderId) {
    const rows = q(`SELECT a.*, u.name AS by_name FROM order_adjustments a LEFT JOIN users u ON u.id = a.approved_by WHERE a.order_id = ? ORDER BY a.id`).all(orderId);
    const lines = q(`SELECT rl.* FROM return_lines rl JOIN order_adjustments a ON a.id = rl.adjustment_id WHERE a.order_id = ? ORDER BY rl.id`).all(orderId);
    return rows.map(a => ({
      id: a.id, kind: a.kind, value: c2p(a.value_cents), refund: c2p(a.refund_cents), refundMethod: a.refund_method, label: a.label,
      reason: a.reason, createdAt: a.created_at, by: a.by_name,
      items: lines.filter(l => l.adjustment_id === a.id).map(l => ({ name: l.name, qty: l.qty }))
    }));
  }

  // الكمية المرتجعة/المتاحة لكل بند (لشاشة المرتجع)
  function returnedByLine(orderId) {
    return new Map(q(`SELECT rl.order_line_id AS id, SUM(rl.qty) AS qty FROM return_lines rl JOIN order_adjustments a ON a.id = rl.adjustment_id
      WHERE a.order_id = ? GROUP BY rl.order_line_id`).all(orderId).map(r => [r.id, r.qty]));
  }

  return {
    returnOrder, discountOrder, previewAdjustment, createApproval, listApprovals, approvalCounts, approveApproval, rejectApproval, cancelApproval,
    listOrderAdjustments, returnedByLine
  };
}

module.exports = { createAdjustments, KIND_LABEL };
