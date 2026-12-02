/**
 * RelayApp render smoke tests.
 *
 * These guard the Relay shell, not the flows: every section must render
 * its heading and navigation without throwing, with no wallet connected
 * and no network. Live probes (Diana RPC, QoreX) resolve asynchronously
 * and must not block the first paint.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { fakeIndexedDB, resetFakeIdb } from "./__tests__/fakeIdb";
import RelayApp from "./RelayApp";

beforeEach(() => {
  vi.stubGlobal("indexedDB", fakeIndexedDB);
  resetFakeIdb();
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.location.hash = "";
});

function renderAt(hash: string) {
  window.location.hash = hash;
  return render(<RelayApp />);
}

describe("RelayApp shell", () => {
  it("renders the landing hero with Relay's own brand and no app nav", () => {
    renderAt("#relay");
    expect(screen.getByRole("heading", { name: /Only the recipient can open it\./i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Vaultora Relay — home/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Create a wallet/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Connect QoreX/i })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /A sealed document/i })).toBeTruthy();
    expect(screen.getByText(/sealed-document relay/i)).toBeTruthy();
    // The landing is the front door: no app navigation here, and the
    // limits list lives in the audit doc, not on the page.
    expect(screen.queryByRole("navigation", { name: /Relay sections/i })).toBeNull();
    expect(screen.queryByText(/What Relay can't do yet/i)).toBeNull();
  });

  it("renders the app sidebar with navigation on app sections", () => {
    renderAt("#relay/dashboard");
    expect(screen.getByRole("navigation", { name: /Relay sections/i })).toBeTruthy();
    for (const label of ["Dashboard", "Send", "Received", "Verify", "Security"]) {
      expect(screen.getByRole("button", { name: new RegExp(`^${label}$`) })).toBeTruthy();
    }
    // The menu button lives in the top bar, which is display:none on
    // desktop widths (jsdom has no viewport, so it reads as hidden);
    // query it with hidden:true and check the toggle behaviour instead.
    const menu = screen.getByRole("button", { name: /^Menu$/i, hidden: true });
    expect(menu.getAttribute("aria-expanded")).toBe("false");
    expect(menu.getAttribute("aria-controls")).toBe("relay-sidebar");
    fireEvent.click(menu);
    expect(menu.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById("relay-sidebar")?.classList.contains("relay-sidebar--open")).toBe(true);
  });

  it("renders onboarding when routed there", () => {
    renderAt("#relay/onboarding");
    expect(screen.getByRole("heading", { name: /Set up your wallet/i })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /Create a Relay wallet with a passkey/i })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /Connect QoreX/i })).toBeTruthy();
  });

  it("renders the dashboard empty state with no wallet connected", () => {
    renderAt("#relay/dashboard");
    expect(screen.getByRole("heading", { name: /^Dashboard$/i })).toBeTruthy();
    expect(screen.getByText(/No wallet connected\./i)).toBeTruthy();
    expect(screen.getByRole("heading", { name: /No Relay documents yet/i })).toBeTruthy();
  });

  it("renders the history screen with its honest empty state", () => {
    renderAt("#relay/history");
    expect(screen.getByRole("heading", { name: /Transaction history/i })).toBeTruthy();
    expect(screen.getByRole("heading", { name: /No on-chain transactions yet/i })).toBeTruthy();
  });
});
