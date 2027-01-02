import { expect, type Page } from "@playwright/test";

export async function expectTeamTotalAlignment(page: Page, selector: string) {
  const geometry = await page.locator(selector).evaluateAll(elements => {
    const center = (rect: DOMRect) => rect.left + rect.width / 2;
    const textRect = (element: Element) => {
      const range = document.createRange(); range.selectNodeContents(element);
      return { rect: range.getBoundingClientRect(), fragments: range.getClientRects().length };
    };
    const axis = [...elements[0].parentElement!.querySelectorAll('[data-ui="score-axis"] span')].filter(span => span.getBoundingClientRect().height);
    const middle = (rect: DOMRect) => rect.top + rect.height / 2;
    return { axis: axis.map(span => span.textContent), zoom: Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1,
      teams: elements.map(team => {
        const shirt = team.querySelector('[data-ui="shirt"]')!;
        const swatch = shirt.getBoundingClientRect();
        const name = textRect(team.querySelector("header strong")!);
        return { id: team.getAttribute("data-team-id"), kit: shirt.getAttribute("data-kit"), shirtWidth: swatch.width,
          headingOffset: (Math.min(swatch.left, name.rect.left) + Math.max(swatch.right, name.rect.right)) / 2 - center(team.getBoundingClientRect()),
          totals: [...team.querySelectorAll(axis.length ? "dd" : "dt, dd")].map((element, index) => {
            const text = textRect(element);
            return { text: element.textContent, axisOffset: axis.length ? middle(axis[index].getBoundingClientRect()) - middle(element.getBoundingClientRect()) : 0,
              offset: center(text.rect) - center(team.getBoundingClientRect()), fragments: text.fragments };
          }),
        };
      }),
    };
  });
  expect(geometry.teams.map(team => team.id)).toEqual(["red", "blue", "yellow"]);
  for (const team of geometry.teams) {
    expect(team.kit).toBe(team.id);
    expect(team.shirtWidth).toBeGreaterThan(0);
    expect(team.totals).toHaveLength(geometry.axis.length ? 2 : 4);
    if (geometry.axis.length) expect(geometry.axis).toEqual(["Conceded", "Scored"]);
    expect(Math.abs(team.headingOffset), `${team.id} heading and swatch are centred together`).toBeLessThanOrEqual(1.5 * geometry.zoom);
    for (const total of team.totals) {
      expect(Math.abs(total.axisOffset), "Shared label is aligned with every team").toBeLessThanOrEqual(1.5 * geometry.zoom);
      expect(total.fragments, `${team.id} ${total.text} is not fragmented`).toBe(1);
      expect(Math.abs(total.offset), `${team.id} ${total.text} is centred`).toBeLessThanOrEqual(1.5 * geometry.zoom);
    }
  }
}
