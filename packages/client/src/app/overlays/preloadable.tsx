import { Component, type ComponentType, lazy, type ReactNode, useState } from "react";

/** The files of a part did not arrive; any other error of it is a defect and goes on upwards. */
class PartMissing extends Error {}

export type MissingPartProps = {
  /** Loads it again; the message stays until the part is there. */
  onRetry: () => Promise<void>;
};

class MissingBoundary extends Component<
  { renew: () => void; missing: () => ReactNode; children: ReactNode },
  { error: unknown }
> {
  state = { error: undefined as unknown };

  static getDerivedStateFromError(error: unknown) {
    return { error };
  }

  componentDidCatch() {
    this.props.renew();
  }

  render() {
    const { error } = this.state;
    if (error === undefined) return this.props.children;
    if (!(error instanceof PartMissing)) throw error;
    return this.props.missing();
  }
}

/**
 * A component that loads on demand and may be loaded ahead. `lazy` alone makes its boundary wait
 * once even when the module is there, at least 300 ms; loaded ahead, this one shows at once.
 * While its files cannot be loaded, `Missing` stands in its place, with the same props (T-709).
 */
export function preloadable<Props extends object>(
  load: () => Promise<{ default: ComponentType<Props> }>,
  Missing: ComponentType<Props & MissingPartProps>,
) {
  let loaded: ComponentType<Props> | undefined;
  const preload = async () => {
    const module = await load().catch((cause: unknown) => {
      throw new PartMissing(`A part of the application could not be loaded: ${cause}`, { cause });
    });
    loaded = module.default;
    return module;
  };
  const onDemand = () => lazy(preload) as unknown as ComponentType<Props>;
  // `lazy` keeps its failure. Not replaced while rendering, where it would load without an end.
  let Lazy = onDemand();
  const renew = () => {
    Lazy = onDemand();
  };
  function Part(props: Props) {
    // Chosen once: another component in its place would start over.
    const [Shown] = useState(() => loaded ?? Lazy);
    return <Shown {...props} />;
  }
  function Preloadable(props: Props) {
    const [attempt, setAttempt] = useState(0);
    const onRetry = async () => {
      await preload();
      setAttempt((value) => value + 1);
    };
    return (
      <MissingBoundary
        key={attempt}
        renew={renew}
        missing={() => <Missing {...props} onRetry={onRetry} />}
      >
        <Part {...props} />
      </MissingBoundary>
    );
  }
  return Object.assign(Preloadable, { preload, isLoaded: () => loaded !== undefined });
}
