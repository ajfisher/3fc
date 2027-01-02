/** Original, local artwork. No names, colours or markup from a response enter the SVG. */
export const wordmark = `<svg data-ui="wordmark" viewBox="0 0 73 32" fill="currentColor" aria-hidden="true"><path d="M1 1H23V7L16 13C21 13 24 16 24 21C24 28 19 31.5 12 31.5C5 31.5 1 28 0 22L8 21C8.6 23.9 10 25 12.3 25C15 25 16 23.4 16 21.5C16 19 14 18 11.5 18H7V13L14 7.5H1Z"/><path d="M27 1H48V8H35V13H46V20H35V31H27Z"/><path d="M72 11L64 12C63.8 9 62.6 7 60 7C56 7 55 10 55 16S56 25 60 25C62.6 25 64 23 64 19L72 20C71.5 27 67 31.6 59.8 31.6C51 31.6 47 25 47 16C47 6 52 .4 60 .4C66.6 .4 71 4 72 11Z"/></svg>`;

export const pitch = `<svg data-ui="pitch" viewBox="0 0 370 126" aria-hidden="true">
  <circle cx="280" cy="46" r="32" fill="#ffbe86"/>
  <g fill="#9977df">
  <path d="M0 81V45h16v14h12V34h12v24h14V47h14v11h16V12h4V4h2v8h6v38h13V37h13v26h13V23h11v8h7v23h13V39h8V28h6v38h13V47h7V31h6v18h8V10h11v38h10V36h10v21h9V46h10v7h10V39h8v17h12V29h13v33h10V44h10v37Z"/></g>
  <path fill="#6a4caa" d="M0 63q34-16 61-1 30-19 66 1 23-22 55-8 28-6 42 6 26-13 46 1 36-26 60-8 10-4 40-1v28H0Z"/>
  <g stroke="#cabaff" stroke-width="2.4" fill="none" stroke-linejoin="round">
  <path d="M37 74V27m-9-6 20 4-1 7-21-4ZM321 76V22m-12-3 21-5 2 7-21 5Z"/>
  <path stroke-dasharray="2 2" stroke-width="3.5" d="m28 25 18 3m265-6 19-5"/></g>
  <g fill="#392563">
  <path d="M0 68q20-9 59-6 49-20 96 4 37-12 74-2 33-10 64 0 40-18 77-6v23H0Z"/>
  <path d="m8 64 12-28 11 28zm316 6 10-29 13 29zm15-6 14-37 15 37Z"/></g>
  <path fill="#35856f" d="M0 79Q167 55 370 74v52H0Z"/>
  <path fill="#4da98a" d="m0 117 103-47 66-3L62 126H0ZM121 126l81-60 53 1-53 59ZM262 126l23-58 50 4 8 54Z"/>
  <g fill="none" stroke="#baf5d5" opacity=".9" stroke-width="1.7">
  <path d="M0 119 72 77h222l76 42M95 126l89-28 96 28M184 98V76"/><ellipse cx="184" cy="99" rx="34" ry="10"/>
  <path d="M155 77V61h57v16M163 77V67h40v10M16 126 64 101l38 25m169 0 39-25 45 25"/></g>
  <g transform="translate(288 94) rotate(18)"><ellipse cx="0" cy="22" rx="26" ry="5" fill="#215446" transform="rotate(-18)"/>
  <circle r="23" fill="#fff9e9" stroke="#2d1b51" stroke-width="2"/>
  <path fill="#2d1b51" d="m0-9 9 7-4 10H-5L-9-2ZM-13-18Q0-27 12-18l-4 5H-8Zm-9 13 5-1 4 9-4 9q-6-5-5-17ZM22-5l-5-1-4 9 4 9q6-5 5-17ZM-10 20l4-5H6l5 5Q1 25-10 20Z"/>
  <path stroke="#2d1b51" stroke-width="1.6" d="M0-8v-8M9-2l9-3M-9-2l-9-3M-5 8l-2 10M5 8l2 10"/></g>
  <path fill="none" stroke="#95f5cf" stroke-width="2.1" stroke-linecap="round" d="m114 19 5 2 5-3m121 5 4 2 4-3m-79-5 4 2 4-3"/></svg>`;

const patterns = {
  red: '<path fill="var(--trim)" d="M16.6 37 47 14v7L16 44Z"/><path fill="var(--shadow-kit)" d="m17 29 29-22 1 4-30 22Z"/>',
  blue: '<path fill="var(--shadow-kit)" d="M20 11h6v45h-6zm18 0h6v45h-6Z"/><path fill="var(--trim)" d="M30 11h4v46h-4Z"/>',
  yellow: '<path fill="var(--trim)" d="M16 12 32 23 48 12v6L32 29 16 18Z"/><path fill="var(--shadow-kit)" d="M16 23 32 34 48 23v4L32 38 16 27Z"/>',
};

export function teamShirt(teamId: string): string {
  const kit = teamId === "red" || teamId === "blue" || teamId === "yellow" ? teamId : "plain";
  const pattern = kit === "plain" ? "" : patterns[kit];
  return `<svg data-ui="shirt" data-kit="${kit}" viewBox="0 0 64 62" aria-hidden="true" focusable="false">
    <path fill="var(--dye)" d="M22 3 6 10 1 28 13 33 17 26 15 57Q32 60 49 57L47 26 51 33 63 28 58 10 42 3Q32 11 22 3Z"/>
    <path fill="var(--shadow-kit)" d="M6 10 17 26 13 33 1 28ZM58 10 47 26 51 33 63 28ZM15 53Q32 56 49 53v4Q32 60 15 57Z"/>${pattern}<path d="M22 4Q32 22 42 4M2 26l12 5m48-5-12 5" fill="none" stroke="var(--trim)" stroke-width="3.4"/>
    <path fill="var(--shadow-kit)" d="M23 4Q32 10 41 4 32 18 23 4Z"/>
    <g transform="translate(37 17)">
    <circle r="4.3" fill="var(--trim)"/>
    <path d="M0-4V0L3.7 2M0 0-3.7 2" fill="none" stroke="var(--dye)" stroke-width="1.2"/></g></svg>`.replace(/>\s+</g, "><");
}

export const fixtureArt = `<span data-ui="fixture-art" aria-hidden="true">${teamShirt("red")}${teamShirt("blue")}${teamShirt("yellow")}</span>`;
