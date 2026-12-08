-- المرتجعات والخصومات وطلبات الإذن من المدير.
-- كل المبالغ بالقروش. الأعمدة الجديدة في orders لها قيم افتراضية، فالبيانات الحالية ما بتتأثرش.

-- خصم على الطلب (تراكمي) + إجمالي المرتجع + حالة المرتجع (NULL = لا مرتجع)
-- القاعدة: total = subtotal + delivery_fee - discount
ALTER TABLE orders ADD COLUMN discount_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN returned_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN return_status TEXT CHECK (return_status IN ('partial','full'));
CREATE INDEX idx_orders_returned ON orders(return_status) WHERE return_status IS NOT NULL;

-- كل مرتجع أو خصم بيتسجل هنا: value = المبلغ اللي نزل من إجمالي الطلب، refund = اللي اتردّ فعليًا للعميل
CREATE TABLE order_adjustments (
  id            INTEGER PRIMARY KEY,
  order_id      INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  customer_id   INTEGER NOT NULL REFERENCES customers(id),
  kind          TEXT    NOT NULL CHECK (kind IN ('return','discount')),
  value_cents   INTEGER NOT NULL CHECK (value_cents >= 0),
  refund_cents  INTEGER NOT NULL DEFAULT 0 CHECK (refund_cents >= 0),
  refund_method TEXT CHECK (refund_method IN ('cash','vodafone_cash','instapay')),
  label         TEXT,                      -- اسم العرض/الخصم (مثال: عرض الشتاء)
  reason        TEXT,                      -- سبب المرتجع أو الخصم
  requested_by  INTEGER REFERENCES users(id),
  approved_by   INTEGER REFERENCES users(id),
  created_date  TEXT    NOT NULL,
  created_at    TEXT    NOT NULL
);
CREATE INDEX idx_adj_order ON order_adjustments(order_id);
CREATE INDEX idx_adj_date  ON order_adjustments(created_date);

-- القطع المرتجعة (الكمية والقيمة قبل الخصم)
CREATE TABLE return_lines (
  id            INTEGER PRIMARY KEY,
  adjustment_id INTEGER NOT NULL REFERENCES order_adjustments(id) ON DELETE CASCADE,
  order_line_id INTEGER NOT NULL,
  name          TEXT    NOT NULL,
  qty           REAL    NOT NULL CHECK (qty > 0),
  value_cents   INTEGER NOT NULL CHECK (value_cents >= 0)
);
CREATE INDEX idx_return_lines_adj  ON return_lines(adjustment_id);
CREATE INDEX idx_return_lines_line ON return_lines(order_line_id);

-- طلبات الإذن: الكاشير يطلب، والمدير يوافق أو يرفض. عند الموافقة بيتنفّذ الإجراء.
CREATE TABLE approvals (
  id            INTEGER PRIMARY KEY,
  kind          TEXT    NOT NULL CHECK (kind IN ('order_edit','order_delete','order_return','order_discount')),
  order_id      INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  order_code    TEXT    NOT NULL,
  customer_name TEXT,
  payload       TEXT    NOT NULL,          -- JSON بعد التحقق من القيم
  summary       TEXT    NOT NULL,          -- ملخص مقروء للمدير
  reason        TEXT    NOT NULL,
  status        TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  requested_by  INTEGER NOT NULL REFERENCES users(id),
  requested_at  TEXT    NOT NULL,
  decided_by    INTEGER REFERENCES users(id),
  decided_at    TEXT,
  decision_note TEXT
);
CREATE INDEX idx_approvals_status ON approvals(status, requested_at);
CREATE INDEX idx_approvals_user   ON approvals(requested_by, requested_at);
CREATE INDEX idx_approvals_order  ON approvals(order_id);
