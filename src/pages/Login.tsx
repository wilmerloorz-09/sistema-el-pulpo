import { useEffect, useState } from "react";
import { Navigate, useSearchParams } from "react-router-dom";
import { useAuth } from "@/contexts/AuthContext";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { motion } from "framer-motion";
import { AlertCircle, Loader2, LogIn, RefreshCw } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { clearLocalAuthDebris, isTransientLoginMessage } from "@/lib/authLogin";
import { supabase } from "@/integrations/supabase/client";

type LoginBranch = {
  id: string;
  name: string;
};

const LOGIN_BRANCH_DEFAULT = "__select_branch__";

/** Si el destino es Extra, la sucursal del login manda sobre la guardada en el equipo. */
function nextPathForExtra(nextPath: string, selectedBranchId: string | null): string {
  if (!selectedBranchId) return nextPath;
  if (
    nextPath !== "/extra"
    && nextPath !== "/extra-empaquetador"
    && !nextPath.startsWith("/extra?")
    && !nextPath.startsWith("/extra-empaquetador?")
  ) {
    return nextPath;
  }
  const url = new URL(nextPath, window.location.origin);
  url.searchParams.set("sucursal", selectedBranchId);
  return `${url.pathname}${url.search}`;
}

const getLoginErrorMessage = (rawMessage?: string) => {
  const message = rawMessage?.trim() || "No se pudo iniciar sesion.";
  const normalized = message
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  // Saturación / red primero: no confundir con contraseña incorrecta.
  if (isTransientLoginMessage(message)) {
    return "El servidor esta saturado o la tablet tiene sesion vieja. Espera 15–30 segundos e intenta de nuevo. Si sigue fallando, usa \"Limpiar datos locales\" (no hace falta reiniciar el equipo). Preferible ingresar con el correo (email).";
  }

  if (
    normalized.includes("credenciales invalidas") ||
    normalized.includes("invalid login") ||
    normalized.includes("invalid credentials")
  ) {
    return "No se puede ingresar porque el correo/usuario/alias o la contrasena son incorrectos. Revisa los datos e intenta nuevamente.";
  }

  if (normalized.includes("identificador") && normalized.includes("contrasena")) {
    return "No se puede ingresar porque falta el correo/usuario/alias o la contrasena.";
  }

  if (
    normalized.includes("sucursal habilitada")
    || normalized.includes("no tienes acceso")
    || normalized.includes("no disponible")
    || normalized.includes("solo como operativo")
    || normalized.includes("control de personal")
  ) {
    return message;
  }

  if (normalized.includes("sucursal")) {
    return message;
  }

  return message;
};

const Login = () => {
  const { signIn, user, loading: authLoading } = useAuth();
  const [searchParams] = useSearchParams();
  const nextPathRaw = searchParams.get("next");
  const nextPath =
    nextPathRaw && nextPathRaw.startsWith("/") && !nextPathRaw.startsWith("//")
      ? nextPathRaw
      : "/";
  const [identifier, setIdentifier] = useState("");
  const [password, setPassword] = useState("");
  const [branchId, setBranchId] = useState(LOGIN_BRANCH_DEFAULT);
  const [branches, setBranches] = useState<LoginBranch[]>([]);
  const [branchesLoading, setBranchesLoading] = useState(true);
  const [branchesError, setBranchesError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorIsTransient, setErrorIsTransient] = useState(false);
  const [clearingLocal, setClearingLocal] = useState(false);

  // Solo con auth resuelta y sin usuario: corta JWT/refresh basura que satura Auth.
  // No tocar mientras loading (evitar botar una sesión válida al abrir /login).
  // Si next es estación Extra / Extra Empaquetador, no limpiar: un parpadeo de AuthGateLector no debe tumbar el POS.
  useEffect(() => {
    if (authLoading || user) return;
    if (
      nextPath === "/extra"
      || nextPath === "/extra-empaquetador"
      || nextPath === "/extra-acceso"
      || nextPath.startsWith("/lector")
      || nextPath.startsWith("/bebidas")
    ) return;
    let cancelled = false;
    void (async () => {
      try {
        await supabase.auth.signOut({ scope: "local" });
      } catch {
        // ignore
      }
      if (!cancelled) {
        try {
          localStorage.removeItem("authOwnedSingleSession");
          localStorage.removeItem("authSessionActivity");
        } catch {
          // ignore
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [authLoading, user, nextPath]);

  useEffect(() => {
    let cancelled = false;

    const loadBranches = async () => {
      setBranchesLoading(true);
      setBranchesError(null);
      try {
        const { data, error: rpcError } = await supabase.rpc("list_login_branches" as any);
        if (rpcError) throw rpcError;

        const rows = ((data ?? []) as LoginBranch[])
          .filter((row) => row?.id && row?.name)
          .map((row) => ({ id: String(row.id), name: String(row.name) }));

        if (cancelled) return;
        setBranches(rows);
        setBranchId(LOGIN_BRANCH_DEFAULT);
      } catch (err: any) {
        if (cancelled) return;
        setBranches([]);
        setBranchesError(err?.message || "No se pudieron cargar las sucursales.");
        setBranchId(LOGIN_BRANCH_DEFAULT);
      } finally {
        if (!cancelled) setBranchesLoading(false);
      }
    };

    void loadBranches();
    return () => {
      cancelled = true;
    };
  }, []);

  if (authLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    );
  }
  if (user) {
    const destino = nextPathForExtra(
      nextPath,
      branchId && branchId !== LOGIN_BRANCH_DEFAULT ? branchId : null,
    );
    return <Navigate to={destino} replace />;
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    setErrorIsTransient(false);
    try {
      const selectedBranchId =
        branchId && branchId !== LOGIN_BRANCH_DEFAULT ? branchId : null;
      await signIn(identifier, password, selectedBranchId);
    } catch (err: any) {
      const raw = err.message || "Error al iniciar sesion";
      setErrorIsTransient(isTransientLoginMessage(raw));
      setError(getLoginErrorMessage(raw));
    } finally {
      setLoading(false);
    }
  };

  const handleClearLocalAndRetry = async () => {
    setClearingLocal(true);
    try {
      try {
        await supabase.auth.signOut({ scope: "local" });
      } catch {
        // ignore
      }
      clearLocalAuthDebris();
      window.location.reload();
    } finally {
      setClearingLocal(false);
    }
  };

  return (
    <div className="relative flex min-h-screen items-center justify-center overflow-hidden bg-background p-4">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_top_left,rgba(251,191,36,0.18),transparent_22%),radial-gradient(circle_at_bottom_right,rgba(249,115,22,0.14),transparent_26%)]" />
      <motion.div
        initial={{ opacity: 0, y: 20 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
        className="surface-glow w-full max-w-md space-y-8 p-8"
      >
        <div className="text-center space-y-2">
          <img
            src="/logo.png"
            alt="El Pulpo"
            className="mx-auto h-28 w-28 rounded-full object-cover shadow-[0_20px_45px_-30px_rgba(249,115,22,0.75)]"
          />
          <div className="space-y-1">
            <h1 className="font-display text-2xl font-black text-foreground">El Pulpo POS</h1>
            <p className="text-sm text-muted-foreground">Sistema POS</p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-5">
          <div className="space-y-2">
            <Label htmlFor="identifier" className="text-sm font-medium">
              Correo, usuario o alias
            </Label>
            <Input
              id="identifier"
              type="text"
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              placeholder="usuario@elpulpo.com, admin o JuanP"
              required
              autoComplete="username"
              className="h-12 text-base"
            />
          </div>

          <div className="space-y-2">
            <Label htmlFor="password" className="text-sm font-medium">
              Contrasena
            </Label>
            <Input
              id="password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="********"
              required
              autoComplete="current-password"
              className="h-12 text-base"
            />
          </div>

          <div className="space-y-2">
            <Label className="text-sm font-medium">Sucursal</Label>
            <Select
              value={branchId}
              onValueChange={setBranchId}
              disabled={branchesLoading}
            >
              <SelectTrigger className="h-12 rounded-xl text-base">
                <SelectValue
                  placeholder={
                    branchesLoading
                      ? "Cargando sucursales..."
                      : branchesError
                        ? "No se pudieron cargar"
                        : "Selecciona una sucursal"
                  }
                />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={LOGIN_BRANCH_DEFAULT}>
                  Selecciona una sucursal
                </SelectItem>
                {branches.map((branch) => (
                  <SelectItem key={branch.id} value={branch.id}>
                    {branch.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {branchesError ? (
              <p className="text-xs text-destructive">{branchesError}</p>
            ) : null}
          </div>

          <Button
            type="submit"
            disabled={loading}
            className="h-12 w-full gap-2 font-display text-base font-semibold"
          >
            {loading ? <Loader2 className="h-5 w-5 animate-spin" /> : (
              <>
                <LogIn className="h-5 w-5" />
                Iniciar sesion
              </>
            )}
          </Button>
        </form>
      </motion.div>

      <AlertDialog
        open={Boolean(error)}
        onOpenChange={(open) => {
          if (!open) {
            setError(null);
            setErrorIsTransient(false);
          }
        }}
      >
        <AlertDialogContent className="max-w-sm rounded-[24px] border-orange-200">
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2 text-lg font-bold text-foreground">
              <AlertCircle className="h-5 w-5 text-destructive" />
              No se puede ingresar
            </AlertDialogTitle>
            <AlertDialogDescription className="text-sm font-medium text-foreground/80">
              {error}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-col gap-2 sm:flex-col">
            {errorIsTransient ? (
              <Button
                type="button"
                variant="secondary"
                disabled={clearingLocal}
                className="w-full gap-2"
                onClick={() => void handleClearLocalAndRetry()}
              >
                {clearingLocal ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <RefreshCw className="h-4 w-4" />
                )}
                Limpiar datos locales
              </Button>
            ) : null}
            <AlertDialogCancel disabled={clearingLocal}>Cerrar</AlertDialogCancel>
            <AlertDialogAction disabled={clearingLocal} onClick={() => setError(null)}>
              Reintentar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};

export default Login;
