/**
 * The groups the object silhouettes are shown in, in this order; the ids each one holds, in order too.
 * Anything not listed falls in "Otros" at the end, so a new silhouette is never left out of the picker.
 */
export const OBA_GROUPS: { title: string; ids: string[] }[] = [
  {
    title: "Agentes",
    ids: ["clawd", "deepseek", "minimax", "mistral", "pi-coding-agent"],
  },
  {
    title: "Animales",
    ids: ["cat", "bunny", "bull", "duck", "bubble", "ghost", "sprout", "cactus", "mushroom"],
  },
  {
    title: "Naturaleza y espacio",
    ids: ["cloud", "sun", "star", "saturn", "rocket", "ovni", "watering-can"],
  },
  {
    title: "Comida",
    ids: ["manzana", "platano", "tbone", "pumpkin", "donut", "icecream", "cupcake", "mug"],
  },
  {
    title: "Dinero",
    ids: ["lingote-oro", "dollar", "euro", "yen", "pound", "won", "rupee", "ruble", "lira", "hryvnia", "shekel", "dong", "peso", "naira", "baht", "colon", "guarani", "cedi", "euro-currency", "cruzeiro", "franc", "lira-antigua", "mill", "peseta", "rupia-antigua", "kip", "tugrik", "austral", "livre", "spesmilo", "tenge", "manat", "lari", "centavo", "florin", "taka", "riel"],
  },
  {
    title: "Crypto",
    ids: ["bitcoin", "phantom"],
  },
  {
    title: "Juegos",
    ids: ["controller", "godot", "chess-king", "chess-queen", "chess-rook", "chess-bishop", "knight", "chess-pawn"],
  },
  {
    title: "Estudio y trabajo",
    ids: ["pi", "book", "brain", "chat", "heart", "crown", "shield", "witch-hat", "camera", "lightbulb", "magnifier", "paint-brush", "palette", "cursor-flecha", "printer-3d", "tv", "hard-hat", "cone", "wrench", "drill", "cart", "house", "boat", "drum", "barbell"],
  },
];

/** Currency bots: every sign in "Dinero" (the gold bar is not a currency) and the coins in "Crypto". They all get white eyes. */
export const CURRENCY_IDS: ReadonlySet<string> = new Set([
  ...(OBA_GROUPS.find((g) => g.title === "Dinero")?.ids ?? []).filter((id) => id !== "lingote-oro"),
  "bitcoin",
]);
