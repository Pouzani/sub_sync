// Finds an element of index.html, and checks its type when one is given.
export function $(id: string): HTMLElement;
export function $<T extends HTMLElement>(id: string, type: new () => T): T;
export function $(id: string, type: new () => HTMLElement = HTMLElement): HTMLElement {
  const found = document.getElementById(id);
  if (!(found instanceof type)) throw new Error(`The page has no ${type.name} called "${id}".`);
  return found;
}

export function show(id: string, visible: boolean): void {
  $(id).hidden = !visible;
}

export function setText(id: string, text: string): void {
  if ($(id).textContent !== text) $(id).textContent = text;
}
