/**
 * RelayApp render smoke tests.
 *
 * These guard the Relay shell, not the flows: every section must render
 * its heading and navigation without throwing, with no wallet connected
 * and no network. Live probes (Diana RPC, QoreX) resolve asynchronously
 * and must not block the first paint.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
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
  it("renders the landing hero with Relay's own brand and nav", () => {
    renderAt("#relay");
    expect(screen.getByRole("heading", { name: /Only the recipient can open it\./i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Vaultora Relay — home/i })).toBeTruthy();
    expect(screen.getByRole("navigation", { name: /Relay sections/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Create a wallet/i })).toBeTruthy();
    expect(screen.getByText(/What Relay can't do yet/i)).toBeTruthy();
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
