import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Package, Plus, UserRound } from "lucide-react";
import { useBranch } from "@/contexts/BranchContext";
import {
  normalizarCedulaCelular,
  normalizarNombresApellidos,
} from "@/lib/clientesValidacion";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  adminActualizarUsuarioExpress,
  adminCambiarContraseñaUsuarioExpress,
  adminCrearUsuarioExpress,
  adminListarUsuariosExpress,
  type UsuarioExpressAdmin,
} from "@/services/pedidosExpressDb";

const EMPTY_CREATE_FORM = {
  usuario: "",
  contraseña: "",
  repetirContraseña: "",
  cedula: "",
  nombres: "",
  apellidos: "",
  telefono: "",
  sucursalPredeterminadaId: "",
};

function getErrorMessage(error: unknown): string {
  if (error && typeof error === "object") {
    const message = "message" in error ? String((error as { message?: unknown }).message ?? "").trim() : "";
    if (message) return message;
  }
  return "No se pudo completar la operación.";
}

function nombreCompletoExpress(user: Pick<UsuarioExpressAdmin, "nombres" | "apellidos" | "nombre">) {
  const compuesto = `${user.nombres ?? ""} ${user.apellidos ?? ""}`.trim();
  return compuesto || user.nombre;
}

function validarContraseñas(contraseña: string, repetirContraseña: string): string | null {
  if (!contraseña.trim()) return "La contraseña es obligatoria.";
  if (contraseña.length < 6) return "La contraseña debe tener al menos 6 caracteres.";
  if (contraseña !== repetirContraseña) return "Las contraseñas no coinciden.";
  return null;
}

function validarPerfilExpress(params: {
  cedula: string;
  nombres: string;
  apellidos: string;
  telefono: string;
}): string | null {
  const cedula = normalizarCedulaCelular(params.cedula);
  const telefono = normalizarCedulaCelular(params.telefono);

  if (cedula.length !== 10) return "La cédula debe tener exactamente 10 dígitos.";
  if (!params.nombres.trim()) return "Los nombres son obligatorios.";
  if (!params.apellidos.trim()) return "Los apellidos son obligatorios.";
  if (telefono.length < 9 || telefono.length > 10) {
    return "El teléfono debe tener entre 9 y 10 dígitos.";
  }

  return null;
}

export default function UsuariosExpressAdmin() {
  const { isGlobalAdmin, branches } = useBranch();
  const queryClient = useQueryClient();

  const [showCreate, setShowCreate] = useState(false);
  const [editUser, setEditUser] = useState<UsuarioExpressAdmin | null>(null);
  const [passwordUser, setPasswordUser] = useState<UsuarioExpressAdmin | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [createForm, setCreateForm] = useState(EMPTY_CREATE_FORM);

  const [editForm, setEditForm] = useState({
    cedula: "",
    nombres: "",
    apellidos: "",
    telefono: "",
    sucursalPredeterminadaId: "",
    activo: true,
  });

  const [nuevaContraseña, setNuevaContraseña] = useState("");
  const [repetirContraseña, setRepetirContraseña] = useState("");

  const activeBranches = useMemo(
    () => [...branches].filter((b) => b.is_active).sort((a, b) => a.name.localeCompare(b.name, "es")),
    [branches],
  );

  const usersQuery = useQuery({
    queryKey: ["admin-usuarios-express"],
    queryFn: adminListarUsuariosExpress,
    enabled: isGlobalAdmin,
  });

  const createMutation = useMutation({
    mutationFn: () => {
      const passwordError = validarContraseñas(createForm.contraseña, createForm.repetirContraseña);
      if (passwordError) throw new Error(passwordError);

      const profileError = validarPerfilExpress(createForm);
      if (profileError) throw new Error(profileError);

      if (!createForm.usuario.trim()) throw new Error("El usuario es obligatorio.");
      if (!createForm.sucursalPredeterminadaId) throw new Error("Selecciona una sucursal predeterminada.");

      return adminCrearUsuarioExpress({
        usuario: createForm.usuario.trim(),
        contraseña: createForm.contraseña,
        cedula: normalizarCedulaCelular(createForm.cedula),
        nombres: createForm.nombres.trim(),
        apellidos: createForm.apellidos.trim(),
        telefono: normalizarCedulaCelular(createForm.telefono),
        sucursalPredeterminadaId: createForm.sucursalPredeterminadaId,
      });
    },
    onSuccess: async () => {
      setErrorMessage(null);
      setShowCreate(false);
      setCreateForm(EMPTY_CREATE_FORM);
      await queryClient.invalidateQueries({ queryKey: ["admin-usuarios-express"] });
    },
    onError: (error) => setErrorMessage(getErrorMessage(error)),
  });

  const updateMutation = useMutation({
    mutationFn: () => {
      if (!editUser) throw new Error("Usuario no seleccionado.");

      const profileError = validarPerfilExpress(editForm);
      if (profileError) throw new Error(profileError);

      if (!editForm.sucursalPredeterminadaId) throw new Error("Selecciona una sucursal predeterminada.");

      return adminActualizarUsuarioExpress({
        id: editUser.id,
        cedula: normalizarCedulaCelular(editForm.cedula),
        nombres: editForm.nombres.trim(),
        apellidos: editForm.apellidos.trim(),
        telefono: normalizarCedulaCelular(editForm.telefono),
        sucursalPredeterminadaId: editForm.sucursalPredeterminadaId,
        activo: editForm.activo,
      });
    },
    onSuccess: async () => {
      setErrorMessage(null);
      setEditUser(null);
      await queryClient.invalidateQueries({ queryKey: ["admin-usuarios-express"] });
    },
    onError: (error) => setErrorMessage(getErrorMessage(error)),
  });

  const passwordMutation = useMutation({
    mutationFn: () => {
      if (!passwordUser) throw new Error("Usuario no seleccionado.");
      const passwordError = validarContraseñas(nuevaContraseña, repetirContraseña);
      if (passwordError) throw new Error(passwordError);
      return adminCambiarContraseñaUsuarioExpress(passwordUser.id, nuevaContraseña);
    },
    onSuccess: async () => {
      setErrorMessage(null);
      setPasswordUser(null);
      setNuevaContraseña("");
      setRepetirContraseña("");
      await queryClient.invalidateQueries({ queryKey: ["admin-usuarios-express"] });
    },
    onError: (error) => setErrorMessage(getErrorMessage(error)),
  });

  if (!isGlobalAdmin) {
    return (
      <div className="rounded-2xl border border-orange-200 bg-orange-50/50 p-4 text-sm text-muted-foreground">
        Solo administrador global puede gestionar usuarios de Pedidos Express.
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-xl font-black">Usuarios Pedidos Express</h2>
          <p className="text-sm text-muted-foreground">
            Personal interno con acceso a <span className="font-semibold">/pedidos-express</span>
          </p>
        </div>
        <Button type="button" className="rounded-2xl" onClick={() => setShowCreate(true)}>
          <Plus className="mr-2 h-4 w-4" />
          Nuevo usuario
        </Button>
      </div>

      {errorMessage ? (
        <p role="alert" className="rounded-2xl border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive">
          {errorMessage}
        </p>
      ) : null}

      {usersQuery.isLoading ? (
        <div className="flex justify-center py-8">
          <Loader2 className="h-6 w-6 animate-spin text-primary" />
        </div>
      ) : (
        <div className="overflow-x-auto rounded-2xl border border-orange-100 bg-white">
          <table className="min-w-[920px] w-full text-sm">
            <thead className="bg-orange-50/70 text-left text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th className="px-4 py-3">Usuario</th>
                <th className="px-4 py-3">Cédula</th>
                <th className="px-4 py-3">Nombres y apellidos</th>
                <th className="px-4 py-3">Teléfono</th>
                <th className="px-4 py-3">Sucursal predeterminada</th>
                <th className="px-4 py-3">Estado</th>
                <th className="px-4 py-3 text-right">Acciones</th>
              </tr>
            </thead>
            <tbody>
              {(usersQuery.data ?? []).map((user) => (
                <tr key={user.id} className="border-t border-orange-50">
                  <td className="px-4 py-3 font-semibold">{user.usuario}</td>
                  <td className="px-4 py-3">{user.cedula || "—"}</td>
                  <td className="px-4 py-3">{nombreCompletoExpress(user)}</td>
                  <td className="px-4 py-3">{user.telefono || "—"}</td>
                  <td className="px-4 py-3">{user.sucursal_predeterminada_nombre}</td>
                  <td className="px-4 py-3">
                    <span
                      className={
                        user.activo
                          ? "rounded-full bg-emerald-50 px-2 py-1 text-xs font-bold text-emerald-700"
                          : "rounded-full bg-slate-100 px-2 py-1 text-xs font-bold text-slate-600"
                      }
                    >
                      {user.activo ? "Activo" : "Inactivo"}
                    </span>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex justify-end gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="rounded-xl"
                        onClick={() => {
                          setEditUser(user);
                          setEditForm({
                            cedula: user.cedula ?? "",
                            nombres: user.nombres ?? user.nombre,
                            apellidos: user.apellidos ?? "",
                            telefono: user.telefono ?? "",
                            sucursalPredeterminadaId: user.sucursal_predeterminada_id,
                            activo: user.activo,
                          });
                        }}
                      >
                        Editar
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="rounded-xl"
                        onClick={() => {
                          setPasswordUser(user);
                          setNuevaContraseña("");
                          setRepetirContraseña("");
                        }}
                      >
                        Contraseña
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
              {(usersQuery.data ?? []).length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-muted-foreground">
                    <Package className="mx-auto mb-2 h-5 w-5 opacity-60" />
                    No hay usuarios Express registrados.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      )}

      <Dialog open={showCreate} onOpenChange={setShowCreate}>
        <DialogContent className="max-h-[90vh] max-w-md overflow-y-auto rounded-3xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <UserRound className="h-5 w-5" />
              Nuevo usuario Express
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-2">
              <Label>Cédula</Label>
              <Input
                inputMode="numeric"
                value={createForm.cedula}
                onChange={(e) =>
                  setCreateForm((f) => ({ ...f, cedula: normalizarCedulaCelular(e.target.value) }))
                }
                className="rounded-2xl"
                placeholder="10 dígitos"
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>Nombres</Label>
                <Input
                  value={createForm.nombres}
                  onChange={(e) =>
                    setCreateForm((f) => ({ ...f, nombres: normalizarNombresApellidos(e.target.value) }))
                  }
                  className="rounded-2xl"
                />
              </div>
              <div className="space-y-2">
                <Label>Apellidos</Label>
                <Input
                  value={createForm.apellidos}
                  onChange={(e) =>
                    setCreateForm((f) => ({ ...f, apellidos: normalizarNombresApellidos(e.target.value) }))
                  }
                  className="rounded-2xl"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label>Teléfono</Label>
              <Input
                inputMode="numeric"
                value={createForm.telefono}
                onChange={(e) =>
                  setCreateForm((f) => ({ ...f, telefono: normalizarCedulaCelular(e.target.value) }))
                }
                className="rounded-2xl"
                placeholder="9 o 10 dígitos"
              />
            </div>
            <div className="space-y-2">
              <Label>Usuario</Label>
              <Input
                value={createForm.usuario}
                onChange={(e) => setCreateForm((f) => ({ ...f, usuario: e.target.value.toLowerCase() }))}
                className="rounded-2xl"
                autoComplete="off"
              />
            </div>
            <div className="space-y-2">
              <Label>Contraseña</Label>
              <Input
                type="password"
                value={createForm.contraseña}
                onChange={(e) => setCreateForm((f) => ({ ...f, contraseña: e.target.value }))}
                className="rounded-2xl"
                autoComplete="new-password"
              />
            </div>
            <div className="space-y-2">
              <Label>Repetir contraseña</Label>
              <Input
                type="password"
                value={createForm.repetirContraseña}
                onChange={(e) => setCreateForm((f) => ({ ...f, repetirContraseña: e.target.value }))}
                className="rounded-2xl"
                autoComplete="new-password"
              />
            </div>
            <div className="space-y-2">
              <Label>Sucursal predeterminada</Label>
              <Select
                value={createForm.sucursalPredeterminadaId}
                onValueChange={(value) => setCreateForm((f) => ({ ...f, sucursalPredeterminadaId: value }))}
              >
                <SelectTrigger className="rounded-2xl">
                  <SelectValue placeholder="Seleccionar sucursal" />
                </SelectTrigger>
                <SelectContent>
                  {activeBranches.map((branch) => (
                    <SelectItem key={branch.id} value={branch.id}>
                      {branch.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              className="rounded-2xl"
              disabled={createMutation.isPending}
              onClick={() => createMutation.mutate()}
            >
              {createMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Crear"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(editUser)} onOpenChange={(open) => !open && setEditUser(null)}>
        <DialogContent className="max-h-[90vh] max-w-md overflow-y-auto rounded-3xl">
          <DialogHeader>
            <DialogTitle>Editar {editUser?.usuario}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-2">
              <Label>Cédula</Label>
              <Input
                inputMode="numeric"
                value={editForm.cedula}
                onChange={(e) =>
                  setEditForm((f) => ({ ...f, cedula: normalizarCedulaCelular(e.target.value) }))
                }
                className="rounded-2xl"
              />
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>Nombres</Label>
                <Input
                  value={editForm.nombres}
                  onChange={(e) =>
                    setEditForm((f) => ({ ...f, nombres: normalizarNombresApellidos(e.target.value) }))
                  }
                  className="rounded-2xl"
                />
              </div>
              <div className="space-y-2">
                <Label>Apellidos</Label>
                <Input
                  value={editForm.apellidos}
                  onChange={(e) =>
                    setEditForm((f) => ({ ...f, apellidos: normalizarNombresApellidos(e.target.value) }))
                  }
                  className="rounded-2xl"
                />
              </div>
            </div>
            <div className="space-y-2">
              <Label>Teléfono</Label>
              <Input
                inputMode="numeric"
                value={editForm.telefono}
                onChange={(e) =>
                  setEditForm((f) => ({ ...f, telefono: normalizarCedulaCelular(e.target.value) }))
                }
                className="rounded-2xl"
              />
            </div>
            <div className="space-y-2">
              <Label>Sucursal predeterminada</Label>
              <Select
                value={editForm.sucursalPredeterminadaId}
                onValueChange={(value) => setEditForm((f) => ({ ...f, sucursalPredeterminadaId: value }))}
              >
                <SelectTrigger className="rounded-2xl">
                  <SelectValue placeholder="Seleccionar sucursal" />
                </SelectTrigger>
                <SelectContent>
                  {activeBranches.map((branch) => (
                    <SelectItem key={branch.id} value={branch.id}>
                      {branch.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-center justify-between rounded-2xl border border-orange-100 px-4 py-3">
              <Label htmlFor="activo-express">Activo</Label>
              <Switch
                id="activo-express"
                checked={editForm.activo}
                onCheckedChange={(checked) => setEditForm((f) => ({ ...f, activo: checked }))}
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              className="rounded-2xl"
              disabled={updateMutation.isPending}
              onClick={() => updateMutation.mutate()}
            >
              {updateMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Guardar"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(passwordUser)} onOpenChange={(open) => !open && setPasswordUser(null)}>
        <DialogContent className="max-w-md rounded-3xl">
          <DialogHeader>
            <DialogTitle>Nueva contraseña · {passwordUser?.usuario}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <div className="space-y-2">
              <Label>Contraseña</Label>
              <Input
                type="password"
                value={nuevaContraseña}
                onChange={(e) => setNuevaContraseña(e.target.value)}
                className="rounded-2xl"
                autoComplete="new-password"
              />
            </div>
            <div className="space-y-2">
              <Label>Repetir contraseña</Label>
              <Input
                type="password"
                value={repetirContraseña}
                onChange={(e) => setRepetirContraseña(e.target.value)}
                className="rounded-2xl"
                autoComplete="new-password"
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              className="rounded-2xl"
              disabled={passwordMutation.isPending}
              onClick={() => passwordMutation.mutate()}
            >
              {passwordMutation.isPending ? <Loader2 className="h-4 w-4 animate-spin" /> : "Actualizar"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
