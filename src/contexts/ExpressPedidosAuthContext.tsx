import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  cerrarSesionUsuarioExpress,
  iniciarSesionUsuarioExpress,
  obtenerContextoSesionExpress,
  PEDIDOS_EXPRESS_TOKEN_KEY,
  type ContextoSesionExpress,
} from "@/services/pedidosExpressDb";

type ExpressPedidosAuthContextValue = {
  token: string | null;
  contexto: ContextoSesionExpress | null;
  bootLoading: boolean;
  bootError: string | null;
  loginLoading: boolean;
  login: (usuario: string, contraseña: string) => Promise<void>;
  logout: () => Promise<void>;
  refreshContext: () => Promise<void>;
};

const ExpressPedidosAuthContext = createContext<ExpressPedidosAuthContextValue | null>(null);

export function ExpressPedidosAuthProvider({ children }: { children: ReactNode }) {
  const [token, setToken] = useState<string | null>(() => localStorage.getItem(PEDIDOS_EXPRESS_TOKEN_KEY));
  const [contexto, setContexto] = useState<ContextoSesionExpress | null>(null);
  const [bootLoading, setBootLoading] = useState(Boolean(token));
  const [bootError, setBootError] = useState<string | null>(null);
  const [loginLoading, setLoginLoading] = useState(false);

  const clearSession = useCallback(() => {
    localStorage.removeItem(PEDIDOS_EXPRESS_TOKEN_KEY);
    setToken(null);
    setContexto(null);
    setBootError(null);
  }, []);

  const refreshContext = useCallback(async () => {
    const stored = localStorage.getItem(PEDIDOS_EXPRESS_TOKEN_KEY);
    if (!stored) {
      clearSession();
      return;
    }
    const ctx = await obtenerContextoSesionExpress(stored);
    setToken(stored);
    setContexto(ctx);
    setBootError(null);
  }, [clearSession]);

  useEffect(() => {
    let cancelled = false;
    async function boot() {
      if (!token) {
        setBootLoading(false);
        return;
      }
      setBootLoading(true);
      setBootError(null);
      try {
        const ctx = await obtenerContextoSesionExpress(token);
        if (cancelled) return;
        setContexto(ctx);
      } catch (err) {
        if (cancelled) return;
        clearSession();
        setBootError(err instanceof Error ? err.message : "Sesión inválida.");
      } finally {
        if (!cancelled) setBootLoading(false);
      }
    }
    void boot();
    return () => {
      cancelled = true;
    };
  }, [token, clearSession]);

  const login = useCallback(async (usuario: string, contraseña: string) => {
    setLoginLoading(true);
    try {
      const sesion = await iniciarSesionUsuarioExpress(usuario, contraseña);
      localStorage.setItem(PEDIDOS_EXPRESS_TOKEN_KEY, sesion.token_seguro);
      setToken(sesion.token_seguro);
      const ctx = await obtenerContextoSesionExpress(sesion.token_seguro);
      setContexto(ctx);
      setBootError(null);
    } finally {
      setLoginLoading(false);
    }
  }, []);

  const logout = useCallback(async () => {
    const stored = localStorage.getItem(PEDIDOS_EXPRESS_TOKEN_KEY);
    if (stored) {
      try {
        await cerrarSesionUsuarioExpress(stored);
      } catch {
        // Si la sesión ya expiró, igual limpiamos localmente.
      }
    }
    clearSession();
  }, [clearSession]);

  const value = useMemo(
    () => ({
      token,
      contexto,
      bootLoading,
      bootError,
      loginLoading,
      login,
      logout,
      refreshContext,
    }),
    [token, contexto, bootLoading, bootError, loginLoading, login, logout, refreshContext],
  );

  return (
    <ExpressPedidosAuthContext.Provider value={value}>{children}</ExpressPedidosAuthContext.Provider>
  );
}

export function useExpressPedidosAuth() {
  const ctx = useContext(ExpressPedidosAuthContext);
  if (!ctx) {
    throw new Error("useExpressPedidosAuth debe usarse dentro de ExpressPedidosAuthProvider.");
  }
  return ctx;
}
