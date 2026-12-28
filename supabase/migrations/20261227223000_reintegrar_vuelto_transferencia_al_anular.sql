-- Al anular por completo un pago por transferencia, reintegra a caja el vuelto en efectivo
-- que se desconto en el cobro. En anulacion parcial el vuelto pasa al pago que queda activo.

CREATE OR REPLACE FUNCTION public.approve_and_void_payment(p_payment_id uuid, p_request_id uuid, p_reason text, p_current_shift_id uuid, p_requested_by_user_id uuid, p_supervisor_id uuid, p_terminal_id text DEFAULT NULL::text, p_payment_item_selections jsonb DEFAULT NULL::jsonb, p_cash_refund_detail jsonb DEFAULT NULL::jsonb, p_cash_change_return_detail jsonb DEFAULT NULL::jsonb)
 RETURNS TABLE(payment_id uuid, order_id uuid, shift_id uuid, request_id uuid, payment_status text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_refund_method text;
  v_payment_method_name text;
  v_payment_code text;
  v_refund_amount numeric(10,2);
  v_cash_out jsonb;
  v_cash_in jsonb;
  v_has_change_return boolean := false;
  v_result record;
  v_is_transfer boolean := false;
  v_change_ids uuid[] := ARRAY[]::uuid[];
  v_change_return jsonb := '[]'::jsonb;
  v_change_total numeric(10,2) := 0;
  v_change_cashier uuid;
  v_change_opening uuid;
  v_replacement_id uuid;
  v_change_row record;
BEGIN
  SELECT
    COALESCE(
      pvr.refund_method,
      CASE
        WHEN lower(COALESCE(pm.name, '')) LIKE '%transfer%' THEN 'TRANSFER'
        ELSE 'CASH'
      END
    ),
    pm.name,
    p.payment_code,
    pvr.refund_amount,
    COALESCE(pvr.cash_refund_detail, p_cash_refund_detail, '[]'::jsonb),
    COALESCE(pvr.cash_change_return_detail, p_cash_change_return_detail, '[]'::jsonb)
  INTO
    v_refund_method,
    v_payment_method_name,
    v_payment_code,
    v_refund_amount,
    v_cash_out,
    v_cash_in
  FROM public.payment_void_requests pvr
  JOIN public.payments p ON p.id = pvr.payment_id
  LEFT JOIN public.payment_methods pm ON pm.id = p.payment_method_id
  WHERE pvr.id = p_request_id
    AND pvr.payment_id = p_payment_id
  FOR UPDATE OF pvr;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'La solicitud de anulacion no existe';
  END IF;

  v_refund_method := upper(COALESCE(v_refund_method, ''));
  v_is_transfer := lower(COALESCE(v_payment_method_name, '')) LIKE '%transfer%';

  -- Capturar el vuelto original antes de que la devolucion en efectivo agregue CHANGE_OUT.
  IF v_is_transfer THEN
    SELECT COALESCE(p.created_by, p_requested_by_user_id)
    INTO v_change_cashier
    FROM public.payments p
    WHERE p.id = p_payment_id
    FOR UPDATE;

    SELECT COALESCE(array_agg(cm.id), ARRAY[]::uuid[])
    INTO v_change_ids
    FROM public.cash_movements cm
    WHERE cm.payment_id = p_payment_id
      AND cm.shift_id = p_current_shift_id
      AND cm.movement_type = 'CHANGE_OUT'
      AND cm.denomination_id IS NOT NULL
      AND cm.qty_delta > 0;

    -- El vuelto de una transferencia lo reintegra el servidor; no se acepta del cliente.
    IF v_refund_method = 'CASH' THEN
      v_cash_in := '[]'::jsonb;
      UPDATE public.payment_void_requests
      SET cash_change_return_detail = NULL
      WHERE id = p_request_id;
    END IF;
  END IF;
  v_has_change_return := COALESCE(jsonb_array_length(v_cash_in), 0) > 0;

  IF v_refund_method NOT IN ('CASH', 'TRANSFER') THEN
    RAISE EXCEPTION 'La forma de devolucion no es valida';
  END IF;

  IF v_refund_method = 'TRANSFER'
     AND lower(COALESCE(v_payment_method_name, '')) NOT LIKE '%transfer%' THEN
    RAISE EXCEPTION 'La devolucion por transferencia solo aplica a pagos por transferencia';
  END IF;

  IF v_refund_method = 'TRANSFER' THEN
    IF COALESCE(jsonb_array_length(v_cash_out), 0) > 0
       OR COALESCE(jsonb_array_length(v_cash_in), 0) > 0 THEN
      RAISE EXCEPTION 'Una devolucion por transferencia no puede descontar denominaciones de caja';
    END IF;
  END IF;

  IF v_refund_method = 'CASH'
     AND COALESCE(jsonb_array_length(v_cash_out), 0) = 0 THEN
    RAISE EXCEPTION 'Debes cuadrar las denominaciones para devolver el dinero en efectivo';
  END IF;

  UPDATE public.payment_void_requests
  SET refund_method = v_refund_method,
      cash_refund_detail = CASE
        WHEN v_refund_method = 'TRANSFER' THEN NULL
        ELSE COALESCE(cash_refund_detail, v_cash_out)
      END,
      cash_change_return_detail = CASE
        WHEN v_refund_method = 'TRANSFER' THEN NULL
        WHEN v_has_change_return THEN v_cash_in
        ELSE cash_change_return_detail
      END,
      updated_at = now()
  WHERE id = p_request_id;

  -- Camino exacto: aplicar in/out aquí y llamar al legacy SIN denoms (evita doble
  -- CHANGE_OUT y la validación antigua sum(out)=monto).
  IF v_refund_method = 'CASH' AND v_has_change_return THEN
    PERFORM public.apply_payment_void_cash_denoms(
      p_current_shift_id,
      p_requested_by_user_id,
      p_payment_id,
      v_cash_out,
      v_cash_in,
      v_refund_amount
    );

    -- Ocultar denoms al legacy para que no re-aplique ni valide sum(out)=monto.
    UPDATE public.payment_void_requests
    SET cash_refund_detail = NULL
    WHERE id = p_request_id;

    FOR v_result IN
      SELECT *
      FROM public.approve_and_void_payment_legacy_refund_method(
        p_payment_id,
        p_request_id,
        p_reason,
        p_current_shift_id,
        p_requested_by_user_id,
        p_supervisor_id,
        p_terminal_id,
        p_payment_item_selections,
        '[]'::jsonb
      )
    LOOP
      payment_id := v_result.payment_id;
      order_id := v_result.order_id;
      shift_id := v_result.shift_id;
      request_id := v_result.request_id;
      payment_status := v_result.payment_status;
      RETURN NEXT;
    END LOOP;

    -- Restaurar detalle para historial / UI y enriquecer el movimiento de caja.
    UPDATE public.payment_void_requests
    SET cash_refund_detail = v_cash_out,
        cash_change_return_detail = v_cash_in,
        updated_at = now()
    WHERE id = p_request_id;

    UPDATE public.cash_register_movements crm
    SET movement_detail = jsonb_build_object(
      'kind', 'cash_refund_exact_tender',
      'refund_out', v_cash_out,
      'change_return', v_cash_in,
      'totals', jsonb_build_object('refund', ROUND(v_refund_amount::numeric, 2))
    )
    WHERE crm.shift_id = p_current_shift_id
      AND crm.recorded_by = p_supervisor_id
      AND crm.movement_type = 'salida'
      AND ROUND(crm.amount::numeric, 2) = ROUND(COALESCE(v_refund_amount, 0)::numeric, 2)
      AND crm.reason =
        'Anulacion de pago '
        || COALESCE(v_payment_code, substr(p_payment_id::text, 1, 8))
        || ': '
        || p_reason
      AND COALESCE(crm.movement_detail ->> 'kind', '') = 'cash_refund';

    RETURN;
  END IF;

  FOR v_result IN
    SELECT *
    FROM public.approve_and_void_payment_legacy_refund_method(
      p_payment_id,
      p_request_id,
      p_reason,
      p_current_shift_id,
      p_requested_by_user_id,
      p_supervisor_id,
      p_terminal_id,
      p_payment_item_selections,
      CASE WHEN v_refund_method = 'CASH' THEN v_cash_out ELSE '[]'::jsonb END
    )
  LOOP
    payment_id := v_result.payment_id;
    order_id := v_result.order_id;
    shift_id := v_result.shift_id;
    request_id := v_result.request_id;
    payment_status := v_result.payment_status;
    RETURN NEXT;
  END LOOP;

  IF v_is_transfer AND COALESCE(array_length(v_change_ids, 1), 0) > 0 THEN
    SELECT pvr.replacement_payment_id
    INTO v_replacement_id
    FROM public.payment_void_requests pvr
    WHERE pvr.id = p_request_id;

    IF v_replacement_id IS NOT NULL THEN
      -- Anulacion parcial: el vuelto sigue vigente en el pago que queda activo.
      UPDATE public.cash_movements cm
      SET payment_id = v_replacement_id
      WHERE cm.id = ANY (v_change_ids);

      UPDATE public.payments r
      SET change_amount = COALESCE(o.change_amount, 0)
      FROM public.payments o
      WHERE r.id = v_replacement_id
        AND o.id = p_payment_id;
    ELSE
      IF NOT EXISTS (
        SELECT 1 FROM public.cash_shift_denoms csd
        WHERE csd.shift_id = p_current_shift_id AND csd.cashier_id = v_change_cashier
      ) THEN
        v_change_cashier := p_requested_by_user_id;
      END IF;

      SELECT cro.id
      INTO v_change_opening
      FROM public.cash_register_openings cro
      WHERE cro.shift_id = p_current_shift_id
        AND cro.cashier_id = v_change_cashier
        AND cro.status = 'abierta'
      ORDER BY cro.opened_at DESC
      LIMIT 1;

      FOR v_change_row IN
        SELECT
          cm.denomination_id,
          d.label,
          d.value,
          d.image_url,
          SUM(cm.qty_delta)::integer AS qty
        FROM public.cash_movements cm
        JOIN public.denominations d ON d.id = cm.denomination_id
        WHERE cm.id = ANY (v_change_ids)
        GROUP BY cm.denomination_id, d.label, d.value, d.image_url
        ORDER BY d.value DESC, cm.denomination_id
      LOOP
        UPDATE public.cash_shift_denoms csd
        SET qty_current = csd.qty_current + v_change_row.qty
        WHERE csd.shift_id = p_current_shift_id
          AND csd.cashier_id = v_change_cashier
          AND csd.denomination_id = v_change_row.denomination_id;

        IF NOT FOUND THEN
          IF v_change_opening IS NULL THEN
            RAISE EXCEPTION 'No se encontro la caja abierta para reintegrar el vuelto de esta transferencia';
          END IF;
          INSERT INTO public.cash_shift_denoms (
            id, shift_id, cashier_id, opening_id, denomination_id, qty_initial, qty_current
          ) VALUES (
            gen_random_uuid(), p_current_shift_id, v_change_cashier, v_change_opening,
            v_change_row.denomination_id, 0, v_change_row.qty
          );
        END IF;

        INSERT INTO public.cash_movements (
          id, shift_id, movement_type, denomination_id, qty_delta, payment_id, created_at
        ) VALUES (
          gen_random_uuid(), p_current_shift_id, 'PAYMENT_IN', v_change_row.denomination_id,
          v_change_row.qty, p_payment_id, now()
        );

        v_change_total := ROUND(v_change_total + (v_change_row.qty * v_change_row.value)::numeric, 2);
        v_change_return := v_change_return || jsonb_build_array(jsonb_build_object(
          'denomination_id', v_change_row.denomination_id,
          'label', v_change_row.label,
          'value', v_change_row.value,
          'image_url', v_change_row.image_url,
          'qty', v_change_row.qty
        ));
      END LOOP;

      UPDATE public.payment_void_requests
      SET cash_change_return_detail = v_change_return,
          updated_at = now()
      WHERE id = p_request_id;

      INSERT INTO public.audit_log (
        user_id, action, entity, entity_id, before_data, after_data
      ) VALUES (
        p_supervisor_id,
        'transfer_change_returned_on_void',
        'payment',
        p_payment_id::text,
        NULL,
        jsonb_build_object(
          'payment_id', p_payment_id,
          'request_id', p_request_id,
          'shift_id', p_current_shift_id,
          'cashier_id', v_change_cashier,
          'change_total', v_change_total,
          'change_return', v_change_return,
          'created_at', now()
        )
      );
    END IF;
  END IF;

  IF v_refund_method = 'TRANSFER' THEN
    DELETE FROM public.cash_register_movements crm
    WHERE crm.shift_id = p_current_shift_id
      AND crm.recorded_by = p_supervisor_id
      AND crm.movement_type = 'salida'
      AND ROUND(crm.amount::numeric, 2) = ROUND(COALESCE(v_refund_amount, 0)::numeric, 2)
      AND crm.reason =
        'Anulacion de pago '
        || COALESCE(v_payment_code, substr(p_payment_id::text, 1, 8))
        || ': '
        || p_reason
      AND COALESCE(crm.movement_detail ->> 'kind', '') = 'cash_refund';

    INSERT INTO public.audit_log (
      user_id, action, entity, entity_id, before_data, after_data
    )
    VALUES (
      p_supervisor_id,
      'payment_refund_by_transfer',
      'payment',
      p_payment_id::text,
      NULL,
      jsonb_build_object(
        'payment_id', p_payment_id,
        'request_id', p_request_id,
        'shift_id', p_current_shift_id,
        'refund_method', 'TRANSFER',
        'refund_amount', v_refund_amount,
        'requested_by_user_id', p_requested_by_user_id,
        'approved_by_supervisor_id', p_supervisor_id,
        'reason', p_reason,
        'created_at', now()
      )
    );
  END IF;
END;
$function$;
