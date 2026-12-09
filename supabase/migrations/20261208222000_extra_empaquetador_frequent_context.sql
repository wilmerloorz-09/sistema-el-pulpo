-- Frecuentes de Extra empaquetador, independientes de Extra normal.

ALTER TABLE public.extra_frequent_products
  DROP CONSTRAINT IF EXISTS extra_frequent_products_context_check;

ALTER TABLE public.extra_frequent_products
  ADD CONSTRAINT extra_frequent_products_context_check
  CHECK (context IN ('MESA', 'TAKEOUT', 'EXPRESS', 'EXTRA', 'EXTRA_EMPAQUETADOR'));

-- Copia la lista actual de Extra normal para que Empaquetador no arranque vacío.
-- A partir de aquí cada contexto se edita por separado.
INSERT INTO public.extra_frequent_products (
  branch_id,
  context,
  menu_node_id,
  display_order
)
SELECT
  e.branch_id,
  'EXTRA_EMPAQUETADOR',
  e.menu_node_id,
  e.display_order
FROM public.extra_frequent_products e
WHERE e.context = 'EXTRA'
  AND NOT EXISTS (
    SELECT 1
    FROM public.extra_frequent_products x
    WHERE x.branch_id = e.branch_id
      AND x.context = 'EXTRA_EMPAQUETADOR'
      AND x.menu_node_id = e.menu_node_id
  );
