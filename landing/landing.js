/**
 * Gai landing page: bundle picker, mobile nav toggle and API key visibility.
 * Kept dependency-free and separate from the module script so the page still
 * works if the bundle is missing.
 */

/**
 * Wires the navigation toggle, the bundle picker and the API key visibility
 * toggle.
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

  const apikeyToggle = document.getElementById("apikey-toggle");
  const apikey = document.getElementById("apikey");
  apikeyToggle.addEventListener("change", () => {
    apikey.type = apikeyToggle.checked ? "text" : "password";
  });
}

main();
