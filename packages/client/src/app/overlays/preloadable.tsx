import { type ComponentType, lazy, useState } from "react";

/**
 * A component that loads on demand and may be loaded ahead. `lazy` alone makes its boundary wait
 * once even when the module is there, at least 300 ms; loaded ahead, this one shows at once.
 */
export function preloadable<Props extends object>(
  load: () => Promise<{ default: ComponentType<Props> }>,
) {
  let loaded: ComponentType<Props> | undefined;
  const preload = async () => {
    const module = await load();
    loaded = module.default;
    return module;
  };
  const Lazy = lazy(preload) as unknown as ComponentType<Props>;
  function Preloadable(props: Props) {
    // Chosen once: another component in its place would start over.
    const [Shown] = useState(() => loaded ?? Lazy);
    return <Shown {...props} />;
  }
  return Object.assign(Preloadable, { preload, isLoaded: () => loaded !== undefined });
}
