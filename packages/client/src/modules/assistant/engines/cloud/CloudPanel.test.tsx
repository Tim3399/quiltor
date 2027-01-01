import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { I18nProvider } from "../../../../i18n";
import { createPlatformGateway } from "../../../../platform";
import { createCloudPanel } from "./CloudPanel";
import { createCloudStore } from "./cloudStore";
import { validModel } from "./keyCheck";
import { ALL_PROVIDERS } from "./profiles";

// Made up for these tests: no provider ever gave them out.
const OPENAI_KEY = "sk-proj-only-made-up-for-the-test-7Q2x";
const ANTHROPIC_KEY = "sk-ant-api03-only-made-up-for-the-test-9Z4w";

function setUp() {
  const platform = createPlatformGateway();
  platform.secrets.setHolder("user:ada");
  const store = createCloudStore(ALL_PROVIDERS, () => platform);
  const Panel = createCloudPanel(store);
  const view = render(
    <I18nProvider>
      <Panel />
    </I18nProvider>,
  );
  return { store, view };
}

function enter(key: string) {
  fireEvent.change(screen.getByLabelText("API-Schlüssel"), { target: { value: key } });
  fireEvent.click(screen.getByRole("button", { name: "Schlüssel verwenden" }));
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

describe("the panel of an own key (T-264)", () => {
  it("says before the field who gets the texts, where, and who pays", () => {
    setUp();
    const notice = screen.getByText(/Der Assistent antwortet dann über OpenAI in den USA/);
    expect(notice).toHaveTextContent("OpenAI rechnet jede Anfrage mit dir ab");
    expect(notice).toHaveTextContent("nur an OpenAI, nicht an Quiltor");
    const field = screen.getByLabelText("API-Schlüssel");
    expect(notice.compareDocumentPosition(field)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(field).toHaveAttribute("type", "password");
    expect(field).toHaveAttribute("autocomplete", "off");

    fireEvent.change(screen.getByLabelText("KI-Anbieter"), { target: { value: "anthropic" } });
    expect(screen.getByText(/antwortet dann über Anthropic in den USA/)).toBeInTheDocument();
  });

  it("keeps the key for the tab and shows only its last four characters", () => {
    const { store, view } = setUp();
    enter(`  ${OPENAI_KEY} `);
    expect(screen.getByText("OpenAI · Schlüssel endet auf 7Q2x")).toBeInTheDocument();
    expect(view.container.innerHTML).not.toContain(OPENAI_KEY.slice(0, -4));
    expect(document.activeElement?.tagName).toBe("SUMMARY");
    expect(store.access("openai").key).toBe(OPENAI_KEY);
    expect(JSON.stringify({ ...localStorage })).not.toContain(OPENAI_KEY);

    // A new session of the browser.
    sessionStorage.clear();
    expect(store.access("openai").key).toBeNull();
  });

  it("keeps it on the device with the box ticked, and forgets it in both places", () => {
    const { store } = setUp();
    fireEvent.click(screen.getByLabelText("Auf diesem Gerät merken"));
    enter(OPENAI_KEY);
    sessionStorage.clear();
    expect(store.access("openai").key).toBe(OPENAI_KEY);

    fireEvent.click(screen.getByRole("button", { name: "Schlüssel vergessen" }));
    expect(store.access("openai").key).toBeNull();
    expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).not.toContain(OPENAI_KEY);
    expect(screen.getByLabelText("API-Schlüssel")).toBeInTheDocument();
  });

  it.each([
    ["sk-ant-oat01-only-made-up-for-the-test", /die Anmeldung eines Abos.*API-Schlüssel/],
    ["eyJhbGciOiJub25lIn0.bWFkZS11cA.c2ln", /die Anmeldung eines Abos/],
    [ANTHROPIC_KEY, /ein Schlüssel von Anthropic/],
    ["zu kurz", /kein vollständiger API-Schlüssel/],
  ])("refuses %s and says why", (key, words) => {
    const { store } = setUp();
    enter(key);
    const field = screen.getByLabelText("API-Schlüssel");
    expect(field).toHaveAccessibleDescription(words);
    expect(field).toHaveFocus();
    expect(store.access("openai").key).toBeNull();
  });

  it("takes a model of her own per provider, and no key in its place", () => {
    const { store } = setUp();
    const name = (value: string) => {
      const field = screen.getByLabelText("Modell");
      fireEvent.change(field, { target: { value } });
      fireEvent.blur(field);
    };
    name("gpt-6.2-sol");
    expect(store.access("openai")).toMatchObject({ model: "gpt-6.2-sol", ownModel: true });
    expect(store.access("anthropic").ownModel).toBe(false);
    name(OPENAI_KEY);
    expect(screen.getByText(/So heißt kein Modell/)).toBeInTheDocument();
    expect(store.access("openai").model).toBe("gpt-6.2-sol");
    expect(validModel(ANTHROPIC_KEY)).toBe(false);
    name("");
    expect(store.access("openai")).toMatchObject({ model: "gpt-6-luna", ownModel: false });
  });

  it("sees a key another tab forgot on this device", () => {
    const { store } = setUp();
    act(() => store.saveKey(OPENAI_KEY, true));
    localStorage.clear();
    act(() => {
      window.dispatchEvent(new Event("storage"));
    });
    expect(store.getState().key).toBeNull();
  });
});
