-- Perfil ampliado para usuarios Pedidos Express.

ALTER TABLE public.usuarios_express
  ADD COLUMN IF NOT EXISTS cedula text,
  ADD COLUMN IF NOT EXISTS nombres text,
  ADD COLUMN IF NOT EXISTS apellidos text,
  ADD COLUMN IF NOT EXISTS telefono text;

UPDATE public.usuarios_express
SET nombres = btrim(nombre)
WHERE COALESCE(btrim(nombres), '') = ''
  AND COALESCE(btrim(nombre), '') <> '';

UPDATE public.usuarios_express
SET apellidos = ''
WHERE apellidos IS NULL;

UPDATE public.usuarios_express
SET telefono = ''
WHERE telefono IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ux_usuarios_express_cedula
  ON public.usuarios_express (cedula)
  WHERE cedula IS NOT NULL AND btrim(cedula) <> '';

CREATE OR REPLACE FUNCTION public._nombre_completo_usuario_express(p_nombres text, p_apellidos text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path = public
AS $$
  SELECT NULLIF(btrim(concat_ws(' ', btrim(COALESCE(p_nombres, '')), btrim(COALESCE(p_apellidos, '')))), '');
$$;

CREATE OR REPLACE FUNCTION public.admin_listar_usuarios_express()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_global_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Solo administrador global puede consultar usuarios Express.';
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'id', u.id,
      'usuario', u.usuario,
      'nombre', COALESCE(public._nombre_completo_usuario_express(u.nombres, u.apellidos), u.nombre),
      'cedula', u.cedula,
      'nombres', u.nombres,
      'apellidos', u.apellidos,
      'telefono', u.telefono,
      'activo', u.activo,
      'sucursal_predeterminada_id', u.sucursal_predeterminada_id,
      'sucursal_predeterminada_nombre', b.name,
      'creado_en', u.creado_en,
      'actualizado_en', u.actualizado_en
    ) ORDER BY u.nombres, u.apellidos, u.usuario)
    FROM public.usuarios_express u
    JOIN public.branches b ON b.id = u.sucursal_predeterminada_id
  ), '[]'::jsonb);
END;
$$;

DROP FUNCTION IF EXISTS public.admin_crear_usuario_express(text, text, text, uuid);

CREATE OR REPLACE FUNCTION public.admin_crear_usuario_express(
  p_usuario text,
  p_contraseña text,
  p_cedula text,
  p_nombres text,
  p_apellidos text,
  p_telefono text,
  p_sucursal_predeterminada_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id uuid;
  v_cedula text := regexp_replace(COALESCE(p_cedula, ''), '\D', '', 'g');
  v_telefono text := regexp_replace(COALESCE(p_telefono, ''), '\D', '', 'g');
  v_nombre_completo text;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_global_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Solo administrador global puede crear usuarios Express.';
  END IF;

  IF NULLIF(btrim(p_usuario), '') IS NULL
    OR NULLIF(p_contraseña, '') IS NULL
    OR NULLIF(btrim(p_nombres), '') IS NULL
    OR NULLIF(btrim(p_apellidos), '') IS NULL THEN
    RAISE EXCEPTION 'Usuario, contraseña, nombres y apellidos son obligatorios.';
  END IF;

  IF char_length(v_cedula) <> 10 THEN
    RAISE EXCEPTION 'La cédula debe tener exactamente 10 dígitos.';
  END IF;

  IF char_length(v_telefono) < 9 OR char_length(v_telefono) > 10 THEN
    RAISE EXCEPTION 'El teléfono debe tener entre 9 y 10 dígitos.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.usuarios_express u WHERE u.cedula = v_cedula
  ) THEN
    RAISE EXCEPTION 'Ya existe un usuario Express con esa cédula.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.branches b WHERE b.id = p_sucursal_predeterminada_id AND b.is_active = true
  ) THEN
    RAISE EXCEPTION 'La sucursal predeterminada no es valida.';
  END IF;

  v_nombre_completo := public._nombre_completo_usuario_express(p_nombres, p_apellidos);

  INSERT INTO public.usuarios_express (
    usuario,
    contraseña_hash,
    nombre,
    cedula,
    nombres,
    apellidos,
    telefono,
    sucursal_predeterminada_id,
    creado_por
  )
  VALUES (
    lower(btrim(p_usuario)),
    crypt(p_contraseña, gen_salt('bf')),
    v_nombre_completo,
    v_cedula,
    btrim(p_nombres),
    btrim(p_apellidos),
    v_telefono,
    p_sucursal_predeterminada_id,
    auth.uid()
  )
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('id', v_id);
END;
$$;

DROP FUNCTION IF EXISTS public.admin_actualizar_usuario_express(uuid, text, uuid, boolean);

CREATE OR REPLACE FUNCTION public.admin_actualizar_usuario_express(
  p_id uuid,
  p_cedula text,
  p_nombres text,
  p_apellidos text,
  p_telefono text,
  p_sucursal_predeterminada_id uuid,
  p_activo boolean
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cedula text := regexp_replace(COALESCE(p_cedula, ''), '\D', '', 'g');
  v_telefono text := regexp_replace(COALESCE(p_telefono, ''), '\D', '', 'g');
  v_nombre_completo text;
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_global_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Solo administrador global puede actualizar usuarios Express.';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.usuarios_express u WHERE u.id = p_id) THEN
    RAISE EXCEPTION 'Usuario Express no encontrado.';
  END IF;

  IF NULLIF(btrim(p_nombres), '') IS NULL OR NULLIF(btrim(p_apellidos), '') IS NULL THEN
    RAISE EXCEPTION 'Nombres y apellidos son obligatorios.';
  END IF;

  IF char_length(v_cedula) <> 10 THEN
    RAISE EXCEPTION 'La cédula debe tener exactamente 10 dígitos.';
  END IF;

  IF char_length(v_telefono) < 9 OR char_length(v_telefono) > 10 THEN
    RAISE EXCEPTION 'El teléfono debe tener entre 9 y 10 dígitos.';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.usuarios_express u
    WHERE u.cedula = v_cedula
      AND u.id <> p_id
  ) THEN
    RAISE EXCEPTION 'Ya existe otro usuario Express con esa cédula.';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.branches b WHERE b.id = p_sucursal_predeterminada_id AND b.is_active = true
  ) THEN
    RAISE EXCEPTION 'La sucursal predeterminada no es valida.';
  END IF;

  v_nombre_completo := public._nombre_completo_usuario_express(p_nombres, p_apellidos);

  UPDATE public.usuarios_express
  SET
    nombre = v_nombre_completo,
    cedula = v_cedula,
    nombres = btrim(p_nombres),
    apellidos = btrim(p_apellidos),
    telefono = v_telefono,
    sucursal_predeterminada_id = p_sucursal_predeterminada_id,
    activo = COALESCE(p_activo, activo),
    actualizado_en = now()
  WHERE id = p_id;

  IF COALESCE(p_activo, true) = false THEN
    UPDATE public.sesiones_usuario_express
    SET revocado = true
    WHERE usuario_express_id = p_id
      AND revocado = false;
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_crear_usuario_express(text, text, text, text, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_crear_usuario_express(text, text, text, text, text, text, uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.admin_actualizar_usuario_express(uuid, text, text, text, text, uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_actualizar_usuario_express(uuid, text, text, text, text, uuid, boolean) TO authenticated;

NOTIFY pgrst, 'reload schema';
