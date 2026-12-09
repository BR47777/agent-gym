/**
 * A2UI generative-UI entry point for the Agent Gym console.
 *
 * The console mounts this into a container and hands it the `a2ui` SSE frames
 * the pipeline emits. This module owns an A2UI `MessageProcessor` (v0.9 basic
 * catalog) and renders every surface it creates with the official React
 * renderer (`@a2ui/react`).
 *
 * Bundled by `build.mjs` into `a2ui-surface.js`, exposing
 * `window.AgentGymA2UI.mount(container)`.
 */
import { useEffect, useState, type MutableRefObject } from "react";
import { createRoot } from "react-dom/client";
import { MessageProcessor } from "@a2ui/web_core";
import { basicCatalog } from "@a2ui/web_core/v0_9/basic_catalog";
import { injectBasicCatalogStyles } from "@a2ui/web_core/v0_9/basic_catalog";
import { A2uiSurface, MarkdownContext } from "@a2ui/react";
import { injectStyles } from "@a2ui/react/styles";
import { renderMarkdown } from "@a2ui/markdown-it";
import "./styles.css";

/** Imperative handle the console drives the surface with. */
export interface A2uiHandle {
  /** Feed A2UI protocol messages (createSurface / updateComponents / …). */
  push(messages: unknown): void;
  /** Drop the current surface and start a fresh run. */
  reset(): void;
}

function createProcessor(): MessageProcessor {
  // The processor keeps its own copy of the catalogs.
  return new MessageProcessor([basicCatalog as never]);
}

function A2uiView({ handleRef }: { handleRef: MutableRefObject<A2uiHandle | null> }) {
  const [processor, setProcessor] = useState<MessageProcessor>(createProcessor);
  const [surfaces, setSurfaces] = useState(() => Array.from(processor.model.surfacesMap.values()));

  useEffect(() => {
    const sync = () => setSurfaces(Array.from(processor.model.surfacesMap.values()));
    sync();
    const created = processor.onSurfaceCreated(sync);
    const deleted = processor.onSurfaceDeleted(sync);
    return () => {
      created.unsubscribe();
      deleted.unsubscribe();
      processor.dispose();
    };
  }, [processor]);

  useEffect(() => {
    handleRef.current = {
      push: (messages) => processor.processMessages(messages as never),
      reset: () => setProcessor(createProcessor()),
    };
  }, [processor, handleRef]);

  if (surfaces.length === 0) {
    return <div className="agym-a2ui-empty">The agent will draw its result here as generative UI…</div>;
  }
  return (
    <>
      {surfaces.map((surface) => (
        <A2uiSurface key={surface.id} surface={surface} />
      ))}
    </>
  );
}

/** Mount the A2UI surface renderer into `container`; returns a control handle. */
export function mount(container: HTMLElement): A2uiHandle {
  injectStyles();
  injectBasicCatalogStyles();

  const handleRef: MutableRefObject<A2uiHandle | null> = { current: null };
  createRoot(container).render(
    <MarkdownContext.Provider value={renderMarkdown}>
      <A2uiView handleRef={handleRef} />
    </MarkdownContext.Provider>,
  );
  return {
    push: (messages) => handleRef.current?.push(messages),
    reset: () => handleRef.current?.reset(),
  };
}
