/* =========================================================
   Kleine Hilfsfunktionen (lagen früher im Training-Code)
   ========================================================= */
const uid = () => Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36);
const dec = v => v === "" || v == null ? "" : String(v).replace(".", ",");
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/* ---------- Untertitel in der Kopfzeile ---------- */
function updateSub() {
  let t = "";
  if (currentTab === "heute") t = new Date().toLocaleDateString("de-DE", { weekday: "long", day: "numeric", month: "long" });
  else if (currentTab === "kuehlschrank") t = plural(products.filter(inStock).length, "Produkt vorrätig", "Produkte vorrätig");
  else if (currentTab === "produkte") t = `${plural(products.length, "Lebensmittel", "Lebensmittel")} · ${plural(templates.length, "Mahlzeit", "Mahlzeiten")}`;
  else if (currentTab === "vorschlaege") {
    const k = RECIPES.filter(r => (curDiet() === "alle" || recipeDiet(r)[curDiet()]) && analyzeRecipe(r).missing.length === 0).length;
    t = k ? `${plural(k, "Rezept", "Rezepte")} kannst du jetzt kochen` : "Fitness-Rezepte für deinen Kühlschrank";
  }
  $("subtitle").textContent = t;
}
new MutationObserver(updateSub).observe($("view"), { childList: true });
