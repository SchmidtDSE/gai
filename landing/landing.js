/**
 * Gai landing page: bundle picker and mobile nav toggle. Kept dependency-free
 * and separate from the module script so the page still works if the bundle
 * is missing.
 */

/**
 * Wires the navigation toggle and the bundle picker.
 */
function main() {
  const toggle = document.getElementById("navtoggle");
  const nav = toggle.closest("nav");
  toggle.addEventListener("click", () => {
    const open = nav.classList.toggle("open");
    toggle.setAttribute("aria-expanded", String(open));
  });

  const select = document.getElementById("bundle-select");
  const pres = document.querySelectorAll("pre[data-bundle]");
  select.addEventListener("change", () => {
    pres.forEach((pre) => {
      pre.hidden = pre.dataset.bundle !== select.value;
    });
    const visible = document.querySelector(`pre[data-bundle="${select.value}"] code`);
    if (window.Prism && visible) {
      Prism.highlightElement(visible);
    }
  });
}

main();
