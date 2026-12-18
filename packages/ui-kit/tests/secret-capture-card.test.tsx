/**
 * The secret capture card (#5703): the destinations and the header come
 * before a masked, never-autocompleted input, and a stored secret of the same
 * name is named with its current destinations.
 */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { SecretCaptureCard, secretPlacementLabel } from "../src/agents/SecretCaptureCard.js";

const noop = () => {};
const store = async () => {};
const base = {
  name: "ITHACA_HARBOUR_TOKEN",
  purpose: "The harbour-schedule skill reads tomorrow's berths.",
  origins: ["https://api.ithaca.invalid", "https://berths.ithaca.invalid"],
  placement: "bearer",
  onStore: store,
  onDecline: noop,
};

describe("SecretCaptureCard", () => {
  test("the origins and header come before a masked input that nothing fills", () => {
    const html = renderToStaticMarkup(<SecretCaptureCard {...base} />);
    const origins = html.indexOf("data-secret-origins");
    const input = html.indexOf("<input");
    expect(origins).toBeGreaterThan(-1);
    expect(input).toBeGreaterThan(origins);
    expect(html).toContain("https://api.ithaca.invalid</li>");
    expect(html).toContain("https://berths.ithaca.invalid</li>");
    expect(html).toContain("as Authorization: Bearer …");
    const tag = html.slice(input, html.indexOf(">", input));
    expect(tag).toContain('type="password"');
    expect(tag).toContain('autoComplete="off"');
    expect(tag).toContain('spellCheck="false"');
    expect(tag).toContain('value=""');
    expect(html).toContain('autoComplete="off"');
    expect(html).not.toContain("data-secret-existing");
    expect(html).not.toContain("replaces stored");
  });

  test("a stored secret of the name is named with where it goes now", () => {
    const html = renderToStaticMarkup(
      <SecretCaptureCard
        {...base}
        existing={{ origins: ["https://api.ithaca.invalid"], placement: "x-api-key" }}
      />,
    );
    expect(html).toContain("replaces stored");
    expect(html).toContain("data-secret-existing");
    expect(html).toContain(
      "The host already holds ITHACA_HARBOUR_TOKEN, sent to https://api.ithaca.invalid as x-api-key: …",
    );
    expect(html).toContain("including destinations it does not have now");
  });

  test("a narrower replacement does not claim new destinations", () => {
    const html = renderToStaticMarkup(
      <SecretCaptureCard
        {...base}
        origins={["https://api.ithaca.invalid"]}
        existing={{ origins: [...base.origins], placement: "bearer" }}
      />,
    );
    expect(html).toContain("Storing replaces its value and where it may be sent.");
    expect(html).not.toContain("including destinations");
  });

  test("placements read as the header line", () => {
    expect(secretPlacementLabel("bearer")).toBe("Authorization: Bearer …");
    expect(secretPlacementLabel("token")).toBe("Authorization: Token …");
    expect(secretPlacementLabel("private-token")).toBe("private-token: …");
  });
});
