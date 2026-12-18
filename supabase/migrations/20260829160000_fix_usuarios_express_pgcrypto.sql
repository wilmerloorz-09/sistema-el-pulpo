-- Fix: crypt/gen_salt viven en schema extensions en Supabase remoto.

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

CREATE OR REPLACE FUNCTION public.iniciar_sesion_usuario_express(
  p_usuario text,
  p_contraseña text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
DECLARE
  v_user record;
  v_token text;
  v_sesion_id uuid;
BEGIN
  IF NULLIF(btrim(p_usuario), '') IS NULL OR NULLIF(p_contraseña, '') IS NULL THEN
    RAISE EXCEPTION 'Usuario y contraseña son obligatorios.';
  END IF;

  SELECT u.*
  INTO v_user
  FROM public.usuarios_express u
  WHERE lower(btrim(u.usuario)) = lower(btrim(p_usuario))
  LIMIT 1;

  IF NOT FOUND OR v_user.activo IS NOT TRUE THEN
    RAISE EXCEPTION 'Credenciales invalidas.';
  END IF;

  IF v_user.contraseña_hash IS DISTINCT FROM extensions.crypt(p_contraseña, v_user.contraseña_hash) THEN
    RAISE EXCEPTION 'Credenciales invalidas.';
  END IF;

  UPDATE public.sesiones_usuario_express
  SET revocado = true
  WHERE usuario_express_id = v_user.id
    AND revocado = false;

  v_token := public._token_seguro_pedidos_express();

  INSERT INTO public.sesiones_usuario_express (
    usuario_express_id,
    token_seguro,
    expira_en
  )
  VALUES (
    v_user.id,
    v_token,
    now() + interval '12 hours'
  )
  RETURNING id INTO v_sesion_id;

  RETURN jsonb_build_object(
    'token_seguro', v_token,
    'expira_en', (now() + interval '12 hours'),
    'usuario_express_id', v_user.id,
    'usuario', v_user.usuario,
    'nombre', v_user.nombre,
    'sucursal_predeterminada_id', v_user.sucursal_predeterminada_id
  );
END;
$$;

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
SET search_path = public, extensions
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
    extensions.crypt(p_contraseña, extensions.gen_salt('bf'::text)),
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

CREATE OR REPLACE FUNCTION public.admin_cambiar_contraseña_usuario_express(
  p_id uuid,
  p_nueva_contraseña text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.is_global_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Solo administrador global puede cambiar contraseñas Express.';
  END IF;

  IF NULLIF(p_nueva_contraseña, '') IS NULL THEN
    RAISE EXCEPTION 'La nueva contraseña es obligatoria.';
  END IF;

  UPDATE public.usuarios_express
  SET
    contraseña_hash = extensions.crypt(p_nueva_contraseña, extensions.gen_salt('bf'::text)),
    actualizado_en = now()
  WHERE id = p_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Usuario Express no encontrado.';
  END IF;

  UPDATE public.sesiones_usuario_express
  SET revocado = true
  WHERE usuario_express_id = p_id
    AND revocado = false;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.iniciar_sesion_usuario_express(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.iniciar_sesion_usuario_express(text, text) TO anon, authenticated;

REVOKE ALL ON FUNCTION public.admin_crear_usuario_express(text, text, text, text, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_crear_usuario_express(text, text, text, text, text, text, uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.admin_cambiar_contraseña_usuario_express(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.admin_cambiar_contraseña_usuario_express(uuid, text) TO authenticated;

NOTIFY pgrst, 'reload schema';
