-- Nombre del repartidor en la orden, para mostrarlo en despacho y caja.

ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS creado_por_usuario_express_nombre text;

UPDATE public.orders o
SET creado_por_usuario_express_nombre = NULLIF(btrim(u.nombre), '')
FROM public.usuarios_express u
WHERE o.creado_por_usuario_express_id = u.id
  AND NULLIF(btrim(COALESCE(o.creado_por_usuario_express_nombre, '')), '') IS NULL;

CREATE OR REPLACE FUNCTION public.trg_orders_nombre_delivery()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.creado_por_usuario_express_id IS NOT NULL
     AND NULLIF(btrim(COALESCE(NEW.creado_por_usuario_express_nombre, '')), '') IS NULL THEN
    SELECT NULLIF(btrim(u.nombre), '')
      INTO NEW.creado_por_usuario_express_nombre
    FROM public.usuarios_express u
    WHERE u.id = NEW.creado_por_usuario_express_id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_orders_nombre_delivery ON public.orders;
CREATE TRIGGER trg_orders_nombre_delivery
  BEFORE INSERT OR UPDATE OF creado_por_usuario_express_id
  ON public.orders
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_orders_nombre_delivery();
