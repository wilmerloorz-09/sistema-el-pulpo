import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  Check,
  ChevronLeft,
  ClipboardList,
  GlassWater,
  ImageIcon,
  Loader2,
  LogOut,
  Minus,
  Package,
  Plus,
  ShoppingBag,
  UtensilsCrossed,
  type LucideIcon,
} from "lucide-react";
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
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import {
  formatPedidosExpressMoney,
  resolvePedidosExpressAncestorIds,
} from "@/lib/pedidosExpressMenuUtils";
import { useExpressPedidosAuth } from "@/contexts/ExpressPedidosAuthContext";
import {
  crearOrdenPedidosExpress,
  listarPedidosEnviadosExpress,
  listarSucursalesPedidosExpress,
  nombreVisibleExpress,
  obtenerMenuPedidosExpress,
  obtenerModificadoresPedidosExpress,
  type MenuNodeExpress,
  type ModificadorExpress,
  type OrdenExpressCreada,
  type PedidoEnviadoExpress,
  type SucursalExpress,
} from "@/services/pedidosExpressDb";

type Step = "menu" | "carrito" | "enviados" | "exito";

function formatPedidoEnviadoHora(iso: string) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("es-EC", {
    timeZone: "America/Guayaquil",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

type CartItem = {
  key: string;
  menuNodeId: string;
  name: string;
  unitPrice: number;
  quantity: number;
  modifierIds: string[];
  modifierNames: string[];
  itemNote: string;
  imageUrl: string | null;
};

function normalizeCategoryLabel(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toUpperCase();
}

function fallbackCategoryIcon(name: string): LucideIcon {
  const normalized = normalizeCategoryLabel(name);
  if (normalized.includes("PLATO")) return UtensilsCrossed;
  if (normalized.includes("BEBIDA")) return GlassWater;
  if (normalized.includes("VARIO")) return Package;
  return ImageIcon;
}

function CategoryTabVisual({
  name,
  imageUrl,
  icon,
}: {
  name: string;
  imageUrl?: string | null;
  icon?: string | null;
}) {
  const [imageFailed, setImageFailed] = useState(false);
  const url = imageUrl?.trim() || "";
  const emoji = icon?.trim() || "";

  if (url && !imageFailed) {
    return (
      <img
        src={url}
        alt=""
        className="h-7 w-7 rounded-lg object-cover"
        onError={() => setImageFailed(true)}
      />
    );
  }

  if (emoji) {
    return <span className="text-lg leading-none">{emoji}</span>;
  }

  const FallbackIcon = fallbackCategoryIcon(name);
  return <FallbackIcon className="h-5 w-5 shrink-0" aria-hidden />;
}

function ProductPhoto({
  name,
  imageUrl,
  icon,
  className,
}: {
  name: string;
  imageUrl?: string | null;
  icon?: string | null;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex shrink-0 items-center justify-center overflow-hidden rounded-2xl bg-orange-50 ring-1 ring-orange-200/70",
        className,
      )}
    >
      {imageUrl ? (
        <img src={imageUrl} alt={name} className="h-full w-full object-cover" />
      ) : icon ? (
        <span className="text-[1.65rem] leading-none">{icon}</span>
      ) : (
        <ImageIcon className="h-1/2 w-1/2 text-muted-foreground/50" />
      )}
    </div>
  );
}

function PedidosExpressLogin() {
  const { login, loginLoading, bootError } = useExpressPedidosAuth();
  const [usuario, setUsuario] = useState("");
  const [contraseña, setContraseña] = useState("");
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    try {
      await login(usuario.trim(), contraseña);
    } catch (err) {
      setError(err instanceof Error ? err.message : "No se pudo iniciar sesión.");
    }
  };

  return (
    <div className="flex min-h-dvh items-center justify-center bg-gradient-to-b from-orange-50 via-white to-amber-50 px-4 pt-safe">
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="w-full max-w-sm space-y-4 rounded-3xl border border-orange-200 bg-white p-6 shadow-sm"
      >
        <div className="space-y-1 text-center">
          <h1 className="font-display text-2xl font-black">Pedidos Express</h1>
          <p className="text-sm text-muted-foreground">Acceso para personal autorizado</p>
        </div>

        <div className="space-y-2">
          <Label htmlFor="usuario-express">Usuario</Label>
          <Input
            id="usuario-express"
            autoComplete="username"
            value={usuario}
            onChange={(e) => setUsuario(e.target.value)}
            className="h-12 rounded-2xl"
            required
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="contraseña-express">Contraseña</Label>
          <Input
            id="contraseña-express"
            type="password"
            autoComplete="current-password"
            value={contraseña}
            onChange={(e) => setContraseña(e.target.value)}
            className="h-12 rounded-2xl"
            required
          />
        </div>

        {error || bootError ? (
          <p role="alert" className="text-sm text-destructive">
            {error || bootError}
          </p>
        ) : null}

        <Button type="submit" className="h-12 w-full rounded-2xl font-bold" disabled={loginLoading}>
          {loginLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Entrar"}
        </Button>
      </form>
    </div>
  );
}

function PedidosExpressApp() {
  const { token, contexto, logout } = useExpressPedidosAuth();
  const [step, setStep] = useState<Step>("menu");
  const [sucursales, setSucursales] = useState<SucursalExpress[]>([]);
  const [sucursalId, setSucursalId] = useState("");
  const [menuNodes, setMenuNodes] = useState<MenuNodeExpress[]>([]);
  const [modLinks, setModLinks] = useState<ModificadorExpress[]>([]);
  const [bootLoading, setBootLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [pathIds, setPathIds] = useState<string[]>([]);
  const [selectedProduct, setSelectedProduct] = useState<MenuNodeExpress | null>(null);
  const [selectedModifiers, setSelectedModifiers] = useState<string[]>([]);
  const [productQty, setProductQty] = useState(1);
  const [cart, setCart] = useState<CartItem[]>([]);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitLoading, setSubmitLoading] = useState(false);
  const [ordenCreada, setOrdenCreada] = useState<OrdenExpressCreada | null>(null);
  const [enviados, setEnviados] = useState<PedidoEnviadoExpress[]>([]);
  const [enviadosLoading, setEnviadosLoading] = useState(false);
  const [enviadosError, setEnviadosError] = useState<string | null>(null);

  useEffect(() => {
    if (!token || !contexto) return;
    setSucursalId(contexto.sucursal_predeterminada_id);
  }, [token, contexto]);

  useEffect(() => {
    if (!token || !sucursalId) return;
    let cancelled = false;

    async function loadBranchData() {
      setBootLoading(true);
      setBootError(null);
      try {
        const [branches, menu, mods] = await Promise.all([
          listarSucursalesPedidosExpress(token),
          obtenerMenuPedidosExpress(token, sucursalId),
          obtenerModificadoresPedidosExpress(token, sucursalId),
        ]);
        if (cancelled) return;
        setSucursales(branches);
        setMenuNodes(menu);
        setModLinks(mods);
        const roots = menu
          .filter((n) => n.node_type === "category" && !n.parent_id)
          .sort((a, b) => a.display_order - b.display_order);
        setPathIds(roots[0]?.id ? [roots[0].id] : []);
        setCart([]);
        setStep("menu");
      } catch (err) {
        if (!cancelled) {
          setBootError(err instanceof Error ? err.message : "No se pudo cargar el menú.");
        }
      } finally {
        if (!cancelled) setBootLoading(false);
      }
    }

    void loadBranchData();
    return () => {
      cancelled = true;
    };
  }, [token, sucursalId]);

  const parentByNodeId = useMemo(() => {
    const map = new Map<string, string | null>();
    for (const node of menuNodes) map.set(node.id, node.parent_id);
    return map;
  }, [menuNodes]);

  const nodesById = useMemo(() => {
    const map = new Map<string, MenuNodeExpress>();
    for (const node of menuNodes) map.set(node.id, node);
    return map;
  }, [menuNodes]);

  const childrenByParent = useMemo(() => {
    const map = new Map<string | null, MenuNodeExpress[]>();
    for (const node of menuNodes) {
      if (node.is_active === false) continue;
      const parentId = node.parent_id;
      const bucket = map.get(parentId) ?? [];
      bucket.push(node);
      map.set(parentId, bucket);
    }
    for (const [key, bucket] of map.entries()) {
      map.set(
        key,
        [...bucket].sort(
          (a, b) => a.display_order - b.display_order || a.name.localeCompare(b.name),
        ),
      );
    }
    return map;
  }, [menuNodes]);

  const categories = useMemo(
    () =>
      menuNodes
        .filter((n) => n.node_type === "category" && !n.parent_id && n.is_active !== false)
        .sort((a, b) => a.display_order - b.display_order || a.name.localeCompare(b.name)),
    [menuNodes],
  );

  const breadcrumb = useMemo(
    () => pathIds.map((id) => nodesById.get(id)).filter((n): n is MenuNodeExpress => Boolean(n)),
    [pathIds, nodesById],
  );

  const activeL1Id = pathIds[0] ?? null;
  const currentNode = breadcrumb[breadcrumb.length - 1] ?? null;

  const visibleNodes = useMemo(() => {
    if (!currentNode) return [];
    return childrenByParent.get(currentNode.id) ?? [];
  }, [childrenByParent, currentNode]);

  const visibleCategories = useMemo(
    () => visibleNodes.filter((n) => n.node_type === "category"),
    [visibleNodes],
  );
  const visibleProducts = useMemo(
    () => visibleNodes.filter((n) => n.node_type === "product"),
    [visibleNodes],
  );

  const productModifiers = useMemo(() => {
    if (!selectedProduct) return [];
    const ancestorIds = resolvePedidosExpressAncestorIds(selectedProduct.id, parentByNodeId);
    const byId = new Map<string, ModificadorExpress>();
    for (const link of modLinks) {
      if (!ancestorIds.includes(link.menu_node_id)) continue;
      if (!byId.has(link.modifier_id)) byId.set(link.modifier_id, link);
    }
    return Array.from(byId.values()).sort(
      (a, b) => a.display_order - b.display_order || a.modifier_name.localeCompare(b.modifier_name),
    );
  }, [selectedProduct, modLinks, parentByNodeId]);

  const cartTotal = useMemo(
    () => cart.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0),
    [cart],
  );
  const cartCount = useMemo(() => cart.reduce((sum, item) => sum + item.quantity, 0), [cart]);

  useEffect(() => {
    if (step !== "enviados" || !token) return;
    const activeToken = token;
    let cancelled = false;

    async function loadEnviados() {
      setEnviadosLoading(true);
      setEnviadosError(null);
      try {
        const rows = await listarPedidosEnviadosExpress(activeToken);
        if (!cancelled) setEnviados(rows);
      } catch (err) {
        if (!cancelled) {
          setEnviados([]);
          setEnviadosError(err instanceof Error ? err.message : "No se pudieron cargar los pedidos enviados.");
        }
      } finally {
        if (!cancelled) setEnviadosLoading(false);
      }
    }

    void loadEnviados();
    return () => {
      cancelled = true;
    };
  }, [step, token]);

  const selectL1 = (nodeId: string) => setPathIds([nodeId]);
  const drillDown = (node: MenuNodeExpress) => {
    const kids = childrenByParent.get(node.id) ?? [];
    if (kids.length === 0) return;
    setPathIds((prev) => [...prev, node.id]);
  };
  const goBackLevel = () => setPathIds((prev) => (prev.length > 1 ? prev.slice(0, -1) : prev));
  const goToBreadcrumbIndex = (index: number) => setPathIds((prev) => prev.slice(0, index + 1));

  const openProduct = (product: MenuNodeExpress) => {
    setSelectedProduct(product);
    setSelectedModifiers([]);
    setProductQty(1);
  };

  const closeProduct = () => {
    setSelectedProduct(null);
    setSelectedModifiers([]);
    setProductQty(1);
  };

  const addToCart = () => {
    if (!selectedProduct) return;
    const price = Number(selectedProduct.price ?? 0);
    if (price <= 0 && !selectedProduct.manual_price_enabled) {
      setSubmitError(`"${nombreVisibleExpress(selectedProduct)}" no tiene precio configurado.`);
      return;
    }
    const modifierNames = productModifiers
      .filter((m) => selectedModifiers.includes(m.modifier_id))
      .map((m) => m.modifier_name);
    const key = `${selectedProduct.id}|${selectedModifiers.slice().sort().join(",")}`;
    setCart((prev) => {
      const existing = prev.find((p) => p.key === key);
      if (existing) {
        return prev.map((p) =>
          p.key === key ? { ...p, quantity: p.quantity + productQty } : p,
        );
      }
      return [
        ...prev,
        {
          key,
          menuNodeId: selectedProduct.id,
          name: nombreVisibleExpress(selectedProduct),
          unitPrice: price,
          quantity: productQty,
          modifierIds: selectedModifiers.slice(),
          modifierNames,
          itemNote: "",
          imageUrl: selectedProduct.image_url,
        },
      ];
    });
    setSubmitError(null);
    closeProduct();
  };

  const updateCartQty = (key: string, delta: number) => {
    setCart((prev) =>
      prev
        .map((item) =>
          item.key === key ? { ...item, quantity: item.quantity + delta } : item,
        )
        .filter((item) => item.quantity > 0),
    );
  };

  const handleSubmit = async () => {
    if (!token) return;
    setSubmitError(null);
    if (cart.length === 0) {
      setSubmitError("Agrega al menos un producto.");
      return;
    }
    setSubmitLoading(true);
    try {
      const result = await crearOrdenPedidosExpress({
        tokenSeguro: token,
        sucursalId,
        items: cart.map((item) => ({
          menu_node_id: item.menuNodeId,
          quantity: item.quantity,
          item_note: item.itemNote || null,
          unit_price: item.unitPrice,
          modifier_ids: item.modifierIds,
        })),
      });
      setOrdenCreada(result);
      setCart([]);
      setStep("exito");
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "No se pudo enviar el pedido.");
    } finally {
      setSubmitLoading(false);
    }
  };

  const sucursalNombre =
    sucursales.find((s) => s.id === sucursalId)?.name ?? contexto?.sucursal_predeterminada_nombre ?? "";

  if (bootLoading && step !== "exito") {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-orange-50 px-4 pt-safe">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  if (bootError) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-orange-50 px-4 pt-safe">
        <div className="w-full max-w-md rounded-3xl border border-destructive/30 bg-white p-6 text-center shadow-sm">
          <p role="alert" className="text-sm font-medium text-destructive">
            {bootError}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex min-h-dvh w-full max-w-md flex-col bg-gradient-to-b from-orange-50 via-white to-amber-50 pt-safe">
      <header className="sticky top-0 z-20 shrink-0 border-b border-orange-100 bg-white/95 px-4 py-3 backdrop-blur">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p className="truncate font-display text-base font-black text-foreground">{sucursalNombre}</p>
            <p className="truncate text-xs font-semibold text-muted-foreground">
              {contexto?.nombre} · Pedidos Express
            </p>
          </div>
          <div className="flex items-center gap-2">
            {step !== "exito" ? (
              <button
                type="button"
                onClick={() => setStep(step === "enviados" ? "menu" : "enviados")}
                className={cn(
                  "inline-flex h-11 items-center gap-1 rounded-2xl border px-3 text-xs font-bold",
                  step === "enviados"
                    ? "border-primary bg-orange-50 text-primary"
                    : "border-orange-200 bg-white text-muted-foreground",
                )}
                aria-label={step === "enviados" ? "Volver al menú" : "Ver enviados"}
              >
                <ClipboardList className="h-4 w-4" />
                Enviados
              </button>
            ) : null}
            {step !== "exito" ? (
              <button
                type="button"
                onClick={() => setStep(step === "carrito" ? "menu" : "carrito")}
                className="relative inline-flex h-11 min-w-11 items-center justify-center rounded-2xl border border-orange-200 bg-orange-50 text-primary"
                aria-label={step === "carrito" ? "Seguir pidiendo" : "Ver carrito"}
              >
                <ShoppingBag className="h-5 w-5" />
                {cartCount > 0 ? (
                  <span className="absolute -right-1 -top-1 flex h-5 min-w-5 items-center justify-center rounded-full bg-rose-500 px-1 text-[10px] font-black text-white">
                    {cartCount}
                  </span>
                ) : null}
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => void logout()}
              className="inline-flex h-11 min-w-11 items-center justify-center rounded-2xl border border-orange-200 bg-white text-muted-foreground"
              aria-label="Cerrar sesión"
            >
              <LogOut className="h-5 w-5" />
            </button>
          </div>
        </div>

        {step === "menu" ? (
          <div className="mt-3">
            <Select value={sucursalId} onValueChange={setSucursalId}>
              <SelectTrigger className="h-10 rounded-2xl border-orange-200 bg-orange-50/60">
                <SelectValue placeholder="Sucursal" />
              </SelectTrigger>
              <SelectContent>
                {sucursales.map((s) => (
                  <SelectItem key={s.id} value={s.id}>
                    {s.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
      </header>

      <main className="flex-1 px-4 py-4 pb-[calc(1rem+env(safe-area-inset-bottom,0px))]">
        {step === "menu" ? (
          <section className="space-y-4">
            {categories.length > 0 ? (
              <div className="flex gap-2 overflow-x-auto pb-1">
                {categories.map((cat) => (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => selectL1(cat.id)}
                    className={cn(
                      "flex min-w-[4.5rem] flex-col items-center gap-1 rounded-2xl border px-2 py-2 text-[10px] font-bold",
                      activeL1Id === cat.id
                        ? "border-primary bg-orange-50 text-primary"
                        : "border-orange-100 bg-white text-muted-foreground",
                    )}
                  >
                    <CategoryTabVisual name={cat.name} imageUrl={cat.image_url} icon={cat.icon} />
                    <span className="line-clamp-2 text-center leading-tight">{cat.name}</span>
                  </button>
                ))}
              </div>
            ) : null}

            {breadcrumb.length > 1 ? (
              <div className="flex items-center gap-1 text-xs">
                <button type="button" onClick={goBackLevel} className="rounded-lg p-1 hover:bg-orange-50">
                  <ChevronLeft className="h-4 w-4" />
                </button>
                {breadcrumb.map((node, index) => (
                  <button
                    key={node.id}
                    type="button"
                    onClick={() => goToBreadcrumbIndex(index)}
                    className={cn(
                      "truncate rounded-lg px-2 py-1 font-semibold",
                      index === breadcrumb.length - 1 ? "text-primary" : "text-muted-foreground hover:bg-orange-50",
                    )}
                  >
                    {node.name}
                  </button>
                ))}
              </div>
            ) : null}

            <div className="grid gap-3">
              {visibleCategories.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => drillDown(cat)}
                  className="flex items-center gap-3 rounded-3xl border border-orange-100 bg-white p-3 text-left shadow-sm"
                >
                  <ProductPhoto name={cat.name} imageUrl={cat.image_url} icon={cat.icon} className="h-14 w-14" />
                  <div className="min-w-0 flex-1">
                    <p className="font-bold">{cat.name}</p>
                    <p className="text-xs text-muted-foreground">Ver subcategoría</p>
                  </div>
                </button>
              ))}

              {visibleProducts.map((product) => (
                <button
                  key={product.id}
                  type="button"
                  onClick={() => openProduct(product)}
                  className="flex items-center gap-3 rounded-3xl border border-orange-100 bg-white p-3 text-left shadow-sm"
                >
                  <ProductPhoto
                    name={product.name}
                    imageUrl={product.image_url}
                    icon={product.icon}
                    className="h-16 w-16"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="font-bold">{nombreVisibleExpress(product)}</p>
                    <p className="text-sm font-black text-primary">
                      {formatPedidosExpressMoney(Number(product.price ?? 0))}
                    </p>
                  </div>
                </button>
              ))}
            </div>
          </section>
        ) : null}

        {step === "carrito" ? (
          <section className="space-y-4">
            <h2 className="font-display text-xl font-black">Tu pedido</h2>
            {cart.length === 0 ? (
              <p className="text-sm text-muted-foreground">El carrito está vacío.</p>
            ) : (
              <div className="space-y-3">
                {cart.map((item) => (
                  <div key={item.key} className="rounded-3xl border border-orange-100 bg-white p-4 shadow-sm">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-bold">{item.name}</p>
                        {item.modifierNames.length > 0 ? (
                          <p className="text-xs text-muted-foreground">{item.modifierNames.join(", ")}</p>
                        ) : null}
                        <p className="mt-1 text-sm font-semibold text-primary">
                          {formatPedidosExpressMoney(item.unitPrice * item.quantity)}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          className="rounded-xl border border-orange-100 p-2"
                          onClick={() => updateCartQty(item.key, -1)}
                        >
                          <Minus className="h-4 w-4" />
                        </button>
                        <span className="min-w-6 text-center font-bold">{item.quantity}</span>
                        <button
                          type="button"
                          className="rounded-xl border border-orange-100 p-2"
                          onClick={() => updateCartQty(item.key, 1)}
                        >
                          <Plus className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {submitError ? (
              <p role="alert" className="text-sm text-destructive">
                {submitError}
              </p>
            ) : null}

            <div className="rounded-3xl border border-orange-200 bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between text-base font-black">
                <span>Total</span>
                <span>{formatPedidosExpressMoney(cartTotal)}</span>
              </div>
              <Button
                type="button"
                className="mt-4 h-12 w-full rounded-2xl font-bold"
                disabled={submitLoading || cart.length === 0}
                onClick={() => void handleSubmit()}
              >
                {submitLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Enviar pedido"}
              </Button>
            </div>
          </section>
        ) : null}

        {step === "enviados" ? (
          <section className="space-y-4">
            <div>
              <h2 className="font-display text-xl font-black">Enviados</h2>
              <p className="text-sm text-muted-foreground">Lo que enviaste hoy.</p>
            </div>

            {enviadosLoading ? (
              <div className="flex justify-center py-10">
                <Loader2 className="h-6 w-6 animate-spin text-primary" />
              </div>
            ) : null}

            {enviadosError ? (
              <p role="alert" className="text-sm text-destructive">
                {enviadosError}
              </p>
            ) : null}

            {!enviadosLoading && !enviadosError && enviados.length === 0 ? (
              <p className="rounded-3xl border border-orange-100 bg-white p-4 text-sm text-muted-foreground">
                Hoy no has enviado pedidos.
              </p>
            ) : null}

            {!enviadosLoading && enviados.length > 0 ? (
              <div className="space-y-3">
                {enviados.map((pedido) => (
                  <article key={pedido.order_id} className="rounded-3xl border border-orange-100 bg-white p-4 shadow-sm">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="font-black">
                          {pedido.order_code || `#${pedido.order_number ?? "—"}`}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {formatPedidoEnviadoHora(pedido.created_at)} · {pedido.branch_name}
                        </p>
                      </div>
                      <p className="shrink-0 font-black text-primary">
                        {formatPedidosExpressMoney(Number(pedido.total ?? 0))}
                      </p>
                    </div>
                    <ul className="mt-3 space-y-2 border-t border-orange-50 pt-3">
                      {(pedido.items ?? []).map((item, index) => (
                        <li key={`${pedido.order_id}-${index}`} className="flex items-start justify-between gap-3 text-sm">
                          <div className="min-w-0">
                            <p className="font-semibold">
                              {item.description} <span className="font-bold text-muted-foreground">x {item.quantity}</span>
                            </p>
                            {item.modifiers?.length ? (
                              <p className="text-xs text-muted-foreground">{item.modifiers.join(", ")}</p>
                            ) : null}
                            {item.note ? (
                              <p className="text-xs text-muted-foreground">{item.note}</p>
                            ) : null}
                          </div>
                          <span className="shrink-0 font-semibold">
                            {formatPedidosExpressMoney(Number(item.total ?? 0))}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </article>
                ))}
              </div>
            ) : null}
          </section>
        ) : null}

        {step === "exito" && ordenCreada ? (
          <section className="flex flex-col items-center gap-4 py-8 text-center">
            <div className="flex h-16 w-16 items-center justify-center rounded-full bg-emerald-100 text-emerald-600">
              <Check className="h-8 w-8" />
            </div>
            <div>
              <h2 className="font-display text-2xl font-black">Pedido enviado</h2>
              <p className="mt-2 text-sm text-muted-foreground">
                {ordenCreada.branch_name} · {ordenCreada.order_code || `#${ordenCreada.order_number ?? "—"}`}
              </p>
              <p className="mt-1 text-lg font-black text-primary">
                {formatPedidosExpressMoney(Number(ordenCreada.total ?? 0))}
              </p>
            </div>
            <div className="flex w-full max-w-xs flex-col gap-2">
              <Button
                type="button"
                className="h-12 w-full rounded-2xl font-bold"
                onClick={() => {
                  setOrdenCreada(null);
                  setStep("enviados");
                }}
              >
                Ver enviados
              </Button>
              <Button
                type="button"
                variant="outline"
                className="h-12 w-full rounded-2xl font-bold"
                onClick={() => {
                  setOrdenCreada(null);
                  setStep("menu");
                }}
              >
                Nuevo pedido
              </Button>
            </div>
          </section>
        ) : null}
      </main>

      <Dialog open={Boolean(selectedProduct)} onOpenChange={(open) => !open && closeProduct()}>
        <DialogContent className="max-w-sm rounded-3xl">
          {selectedProduct ? (
            <>
              <DialogHeader>
                <DialogTitle>{nombreVisibleExpress(selectedProduct)}</DialogTitle>
              </DialogHeader>
              <div className="space-y-4">
                <ProductPhoto
                  name={selectedProduct.name}
                  imageUrl={selectedProduct.image_url}
                  icon={selectedProduct.icon}
                  className="mx-auto h-32 w-32"
                />
                <p className="text-center text-lg font-black text-primary">
                  {formatPedidosExpressMoney(Number(selectedProduct.price ?? 0))}
                </p>

                {productModifiers.length > 0 ? (
                  <div className="space-y-2">
                    <p className="text-sm font-semibold">Modificadores</p>
                    <div className="flex flex-wrap gap-2">
                      {productModifiers.map((mod) => {
                        const active = selectedModifiers.includes(mod.modifier_id);
                        return (
                          <button
                            key={mod.modifier_id}
                            type="button"
                            onClick={() =>
                              setSelectedModifiers((prev) =>
                                active
                                  ? prev.filter((id) => id !== mod.modifier_id)
                                  : [...prev, mod.modifier_id],
                              )
                            }
                            className={cn(
                              "rounded-2xl border px-3 py-2 text-xs font-bold",
                              active
                                ? "border-primary bg-orange-50 text-primary"
                                : "border-orange-100 bg-white text-muted-foreground",
                            )}
                          >
                            {mod.modifier_name}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                <div className="flex items-center justify-center gap-4">
                  <button
                    type="button"
                    className="rounded-2xl border border-orange-100 p-3"
                    onClick={() => setProductQty((q) => Math.max(1, q - 1))}
                  >
                    <Minus className="h-4 w-4" />
                  </button>
                  <span className="min-w-8 text-center text-lg font-black">{productQty}</span>
                  <button
                    type="button"
                    className="rounded-2xl border border-orange-100 p-3"
                    onClick={() => setProductQty((q) => q + 1)}
                  >
                    <Plus className="h-4 w-4" />
                  </button>
                </div>

                <Button type="button" className="h-12 w-full rounded-2xl font-bold" onClick={addToCart}>
                  Agregar al carrito
                </Button>
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default function PedidosExpress() {
  const { token, contexto, bootLoading } = useExpressPedidosAuth();

  if (bootLoading) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-orange-50 px-4 pt-safe">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  if (!token || !contexto) {
    return <PedidosExpressLogin />;
  }

  return <PedidosExpressApp />;
}
