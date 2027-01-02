declare module "pagedjs" {
  export class Previewer {
    preview(
      content: string,
      stylesheets: Array<Record<string, string>>,
      renderTo: HTMLElement,
    ): Promise<unknown>;
    chunker: {
      destroy(): void;
      stop(): void;
      hooks: {
        /** Before a page's overflow is cut off; a returned range takes its place. */
        onOverflow: { register(hook: (overflow?: Range) => Range | undefined): void };
        /** After it is cut off; `page` is what stays. */
        afterOverflowRemoved: {
          register(hook: (removed: DocumentFragment, page: Node) => void): void;
        };
      };
    };
    polisher: { destroy(): void };
  }
}
