// Classes de terrain (Uint8 dans la grille) et coûts relatifs par mode.
// Coût 1 = courir sur un bon chemin. Infinity = infranchissable.

export const C = {
  UNKNOWN: 0,
  ROAD_BIG: 1,
  ROAD_SMALL: 2,
  PATH: 3,
  FOREST: 4,
  SCRUB: 5,
  MEADOW: 6,
  FARMLAND: 7,
  VINEYARD: 8,
  BUILT: 9,
  WATER: 10,
  BUILDING: 11,
  FENCE: 12,
  STREAM: 13,
  RIVER: 14,
  MOTORWAY: 15,
  WETLAND: 16,
  INDUSTRIAL: 17,
  PARK: 18,
  HEDGE: 19,
  FORBIDDEN: 20, // zone interdite (carte de course) : infranchissable
  FORBIDDEN_ROUTE: 21, // route/chemin interdit : se traverse, ne se suit pas
};
export const NCLASS = 22;

export const CLASS_LABELS = [
  'Inconnu', 'Route', 'Petite route', 'Chemin/sentier', 'Forêt', 'Broussailles', 'Prairie',
  'Champ', 'Vigne/verger', 'Zone bâtie', 'Eau', 'Bâtiment', 'Clôture/mur', 'Ruisseau',
  'Rivière', 'Autoroute/voie ferrée', 'Marais', 'Zone industrielle', 'Parc', 'Haie',
  'Zone interdite', 'Route interdite',
];

export const PATH_CLASSES = new Set([C.ROAD_BIG, C.ROAD_SMALL, C.PATH]);
// Classes "linéaires" qui bloquent (préservées lors du sous-échantillonnage)
export const LINE_BARRIERS = new Set([C.FENCE, C.RIVER, C.MOTORWAY, C.HEDGE, C.STREAM, C.FORBIDDEN, C.FORBIDDEN_ROUTE]);

// Coûts de base en terrain (multiplicateur de temps par rapport à un chemin), de jour.
export const BASE_COST = [
  1.6, // UNKNOWN : terrain non cartographié dans OSM
  1.0, // ROAD_BIG
  1.0, // ROAD_SMALL
  1.05, // PATH
  1.8, // FOREST
  3.2, // SCRUB
  1.35, // MEADOW
  1.7, // FARMLAND (labours en décembre)
  1.9, // VINEYARD
  1.5, // BUILT
  Infinity, // WATER
  Infinity, // BUILDING
  25, // FENCE (franchissable en dernier recours)
  4, // STREAM
  Infinity, // RIVER
  Infinity, // MOTORWAY / voie ferrée
  3.5, // WETLAND
  2.5, // INDUSTRIAL
  1.3, // PARK
  8, // HEDGE
  Infinity, // FORBIDDEN
  6, // FORBIDDEN_ROUTE (traverser ≈ +1 min, suivre = très pénalisé)
];
// Classes dont le coût ne dépend pas du mode
const FIXED = new Set([C.FORBIDDEN_ROUTE]);

export const DEFAULT_SETTINGS = {
  pace: 7.0, // min/km sur chemin
  night: 1.3, // facteur de pénalité hors chemin la nuit (1 = de jour)
  pathPenalty: 6, // mode "chemins" : surcoût ajouté hors chemin
  controlTime: 1.0, // min passées par balise (recherche + pointage)
};

// Renvoie un Float32Array(NCLASS) de coûts pour un mode.
export function costTable(mode, settings = DEFAULT_SETTINGS) {
  const t = new Float32Array(NCLASS);
  for (let k = 0; k < NCLASS; k++) {
    const b = BASE_COST[k];
    if (!isFinite(b)) { t[k] = Infinity; continue; }
    if (FIXED.has(k)) { t[k] = b * (mode === 'chemins' ? 2 : 1); continue; }
    if (mode === 'direct') {
      t[k] = PATH_CLASSES.has(k) ? b : 1 + (Math.min(b, 4) - 1) * settings.night;
    } else if (mode === 'chemins') {
      t[k] = PATH_CLASSES.has(k) ? b : settings.pathPenalty + b;
    } else {
      // mixte
      t[k] = PATH_CLASSES.has(k) ? b : 1 + (b - 1) * settings.night;
    }
  }
  return t;
}

