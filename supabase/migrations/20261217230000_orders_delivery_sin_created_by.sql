-- El repartidor no es un usuario del personal. La orden puede quedar sin created_by
-- cuando la crea un usuario de Pedidos Express, igual que el autopedido QR.

ALTER TABLE public.orders
  DROP CONSTRAINT IF EXISTS orders_created_by_autopedido_chk;

ALTER TABLE public.orders
  ADD CONSTRAINT orders_created_by_autopedido_chk
  CHECK (
    es_autopedido_qr = true
    OR creado_por_usuario_express_id IS NOT NULL
    OR created_by IS NOT NULL
  );
