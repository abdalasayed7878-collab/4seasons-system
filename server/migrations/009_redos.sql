-- الإعادة: قطعة طلعت مش كويسة في المراجعة بتتعمل تاني قبل التسليم. مفيش أثر على الأسعار أو المدفوعات.
CREATE TABLE order_redos (
  id           INTEGER PRIMARY KEY,
  order_id     INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  line_id      INTEGER NOT NULL,
  name         TEXT    NOT NULL,                 -- نسخة من اسم القطعة وقت الإعادة
  qty          REAL    NOT NULL CHECK (qty > 0),
  reason       TEXT    NOT NULL,
  status       TEXT    NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
  requested_by INTEGER REFERENCES users(id),
  created_at   TEXT    NOT NULL,
  done_by      INTEGER REFERENCES users(id),
  done_at      TEXT
);
CREATE INDEX idx_redos_order ON order_redos(order_id, status);
CREATE INDEX idx_redos_open  ON order_redos(status) WHERE status = 'open';
