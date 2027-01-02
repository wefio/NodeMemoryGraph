/**
 * Compact dual-view residual reranker (`converged-mlp-bounded-21x24-rocchio-white5-v3`).
 *
 * Combines 19 pruned base features with two single-model, zero-reingest vector views:
 * - `zWhite5`: All-but-the-Top corpus PCA whitening (r = 5, sampled 2-pass block subspace iteration)
 * - `zRocchio`: Top-5 f0 softmax-weighted Rocchio pseudo-relevance feedback (beta = 0.35)
 *
 * Trained via 5-fold user-grouped CV across BGE-small-en-v1.5 and Qwen3-Embedding-0.6B.
 * Pure lexical queries (no queryVector) degrade both vector views cleanly to zero.
 */

import type { SegmentedVectorSoa } from "../../compute/segmented-vector-soa.ts";
import { CONVERGED_FEATURE_DIM, type ConvergedInput } from "./converged-features.ts";
import type { RerankCandidate, RerankContext, WhiteningFrame } from "./rerank-types.ts";

export const CONVERGED_MLP_V3_VERSION = "converged-mlp-bounded-21x24-rocchio-white5-v3" as const;

const INPUT_DIM = 21;
const BASE_COUNT = 19;
const HIDDEN_DIM = 24;
const ALPHA = 0.85;
const WHITEN_COMPONENTS = 5;
const WHITEN_OVERSAMPLE = 5;
const WHITEN_MAX_SAMPLES = 4096;
const WHITEN_SUBSPACE_ITERS = 2;
const WHITEN_MIN_DRIFT_ROWS = 64;
const WHITEN_DRIFT_FRACTION = 0.05;
const JACOBI_MAX_SWEEPS = 40;
const EPS_NORM_SQ = 1e-12;
const ROCCHIO_TOP_K = 5;
const ROCCHIO_BETA = 0.35;

const BASE_FEATURE_INDICES: readonly number[] = [
  3, 4, 5, 6, 7, 8, 11, 14, 16, 17, 18, 19, 20, 21, 23, 24, 25, 27, 28,
];

const FEATURE_NAMES: readonly string[] = [
  "zBm25",
  "zVector",
  "zF0",
  "rrf2",
  "isHybrid",
  "offset0",
  "offset3",
  "offset6",
  "topoBTidf",
  "topoBRank",
  "litIdf",
  "litSatTfIdf",
  "litFrac",
  "litTurnProp",
  "yearMatch",
  "dateCueMatch",
  "numCueMatch",
  "recencyNorm",
  "logLen",
  "zWhite5",
  "zRocchio",
];

const FEATURE_MEAN: readonly number[] = [
  -6.04366723333527e-10, -3.3069122440387844e-10, 2.2806291577470716e-11, 3.991101199529723e-11,
  0.7794642448425293, 5.7728426205994054e-11, 1.7959954357049668e-10, -7.982202399059446e-11,
  1.368377494648243e-10, 1.8387573408329416e-10, -4.048116841737226e-10, 1.7674876839901543e-10,
  -3.1358651786383973e-10, -2.0953280777114003e-10, 0.083414725959301, 0.014332784339785576,
  0.011398072354495525, 3.982370433419646e-9, 6.677967623325287e-10, 8.979977178524834e-11,
  -6.955919173989855e-10,
];

const FEATURE_INV_STD: readonly number[] = [
  1, 1, 1, 1, 2.4119173086874413, 1.007517096552909, 1.007517096552909, 1.007517096552909, 1, 1, 1,
  1, 1, 1, 3.61653106556309, 8.413361160203463, 9.420490890142668, 1.0005265861604091, 1, 1, 1,
];

const W1_FLAT: readonly number[] = [
  -0.20879127085208893, 0.2125842273235321, -0.35982227325439453, 0.29560387134552,
  -0.134036585688591, 0.16410517692565918, -0.3361336290836334, -0.37423646450042725,
  0.39135056734085083, -0.1304272711277008, -0.015289338305592537, -0.054743580520153046,
  -0.27554866671562195, 0.8232483267784119, 0.5686691403388977, 0.06521957367658615,
  0.5468997359275818, -0.0834844708442688, -0.5728891491889954, 0.34782615303993225,
  0.7640885710716248, 0.1306801736354828, -0.12235476821660995, -0.20254512131214142,
  -0.3552137613296509, 1.070448875427246, 0.06180129200220108, 0.4913386106491089,
  0.21474136412143707, -0.07432738691568375, -0.16441066563129425, -0.023722544312477112,
  -0.21463416516780853, 0.07447351515293121, 0.2415606677532196, -1.0066860914230347,
  -0.047058455646038055, 0.35182252526283264, 0.8621171116828918, 0.9665128588676453,
  0.24735109508037567, 0.19531911611557007, -0.5829387903213501, 0.19760628044605255,
  0.41882291436195374, 0.2889378070831299, 0.737074077129364, -0.2900286316871643,
  0.6026643514633179, 0.12545396387577057, -0.6231039762496948, -0.057775143533945084,
  -0.6431347131729126, 0.22334261238574982, 0.327727735042572, 0.1337772160768509,
  -0.12230304628610611, -0.5362527370452881, -0.6952957510948181, -0.2276127189397812,
  -0.019599884748458862, -0.4088636338710785, -0.7668382525444031, 0.22637808322906494,
  0.05106775835156441, 0.15722399950027466, 0.2999037802219391, 0.21859210729599,
  0.14271530508995056, 0.059178732335567474, -0.0380316823720932, 0.08394107967615128,
  0.17526687681674957, 0.01738114096224308, 0.06522156298160553, -0.06029852107167244,
  -0.025644363835453987, -0.009641088545322418, -0.04550867900252342, -0.266025185585022,
  0.22306382656097412, -0.16103920340538025, -0.0541304349899292, -0.21087661385536194,
  0.017165448516607285, 0.4140387177467346, 0.17037317156791687, -0.10046430677175522,
  0.5305023193359375, 0.4192377030849457, 0.3558124899864197, -0.09676185995340347,
  0.3827638328075409, 0.4582200050354004, 0.023308387026190758, -0.25443294644355774,
  -0.2924002707004547, -0.23054425418376923, 0.017248231917619705, -0.24974697828292847,
  -0.9484207630157471, 0.4326240122318268, -0.3000517189502716, -0.05281922593712807,
  0.1403103917837143, 0.09839050471782684, -0.6497620344161987, -0.7546004056930542,
  0.07818138599395752, -0.2417651116847992, 0.19729353487491608, -0.0020085819996893406,
  0.6247062683105469, -0.060392703860998154, 0.0826181024312973, 0.18039840459823608,
  -0.01852857694029808, -0.10269755870103836, -0.13656969368457794, -0.5457856059074402,
  -0.100997194647789, 0.2604374587535858, -0.12688589096069336, -0.4291360378265381,
  0.01388262864202261, 0.21352319419384003, -0.7450987696647644, -0.20831771194934845,
  -0.32919740676879883, 0.062071193009614944, -0.002560404362156987, -0.32156017422676086,
  -0.18780258297920227, 0.1896909922361374, 0.09952633827924728, 0.06260214000940323,
  -0.19105666875839233, -0.1804937869310379, 0.179723858833313, 0.18693844974040985,
  -1.097446322441101, 0.0733061283826828, 0.3537793457508087, 0.10467337816953659,
  -0.7042653560638428, 0.1420810967683792, 0.26567012071609497, 0.17738883197307587,
  0.528840959072113, 0.36931777000427246, -0.10973276197910309, 0.5277249217033386,
  -0.6268042922019958, 0.034945085644721985, 0.42794665694236755, 0.026680471375584602,
  -0.23138263821601868, 0.0018371129408478737, 0.07603775709867477, -0.10320080071687698,
  -0.08847123384475708, -0.5212416052818298, -0.30177903175354004, 0.34780576825141907,
  0.6079258918762207, -0.9517506957054138, -0.5794368386268616, 0.23933619260787964,
  0.15304617583751678, -0.25273144245147705, -0.1968504637479782, 0.028721187263727188,
  -0.2540428638458252, -0.17590735852718353, -0.353771835565567, -0.18344415724277496,
  0.23076285421848297, -0.09906739741563797, -0.3319304287433624, -0.05913172662258148,
  -0.16108006238937378, 0.16405735909938812, 0.37042132019996643, 0.11159401386976242,
  -0.24780768156051636, -1.3780949115753174, 0.7062849402427673, 0.22661468386650085,
  -0.26935550570487976, -0.04146149754524231, 0.5802098512649536, 0.6263617277145386,
  0.04567970335483551, -0.1808464080095291, 0.006000896915793419, 0.5724042057991028,
  0.3455919027328491, 0.035913046449422836, 0.4768792390823364, 0.3621024787425995,
  0.03408301621675491, -0.031226249411702156, 0.46389350295066833, 0.8442067503929138,
  0.28140372037887573, 0.6118634343147278, 0.4938404858112335, 0.16960227489471436,
  0.9200917482376099, 0.019278377294540405, 0.023223090916872025, -0.06613427400588989,
  0.24985679984092712, -0.46545740962028503, 0.1995781809091568, -0.013009825721383095,
  0.3267230689525604, -0.13483527302742004, -0.1781710386276245, -0.3001064658164978,
  -0.3118036687374115, 0.18866117298603058, 0.39893826842308044, -1.2633721828460693,
  -0.2943194508552551, 0.00666043208912015, 0.2785623073577881, 0.20767758786678314,
  0.0900844931602478, 0.1848660260438919, -0.8099325895309448, 0.1587267816066742,
  0.1418047994375229, 0.4606323540210724, 0.07698782533407211, 0.6429182291030884,
  -1.0079855918884277, -0.1572447121143341, -0.3956209123134613, 0.23669417202472687,
  0.1886839121580124, -0.23143470287322998, 0.06156463176012039, -0.3081015646457672,
  0.4889618456363678, -1.7287758588790894, -0.2828231453895569, -0.2622127830982208,
  0.24648480117321014, 0.13710303604602814, 0.747230052947998, -0.2575654089450836,
  0.8234054446220398, -0.1893761307001114, 0.11352254450321198, -0.01267757173627615,
  0.402574747800827, -0.5215462446212769, 0.18691571056842804, 0.6082905530929565,
  0.13415846228599548, -0.06181138753890991, 0.3592231869697571, 0.15649071335792542,
  0.15733660757541656, -0.2552015483379364, 0.1990608274936676, 0.6300231218338013,
  -0.381058931350708, -0.36675113439559937, 0.500714898109436, -0.27949878573417664,
  -0.5397006869316101, -0.1290421485900879, 0.09191033244132996, 0.21764592826366425,
  0.2205219864845276, 0.9124995470046997, 0.1875276118516922, 0.25729551911354065,
  -0.04464147612452507, -0.44458186626434326, 0.06855545938014984, -0.013449488207697868,
  0.3479123115539551, 0.40699267387390137, -0.5961124897003174, -0.07194745540618896,
  -0.6454704999923706, -0.6285299062728882, 0.053326647728681564, -0.40263572335243225,
  -0.4278041422367096, -0.9963230490684509, 0.1259782314300537, 0.7315208911895752,
  0.3787554204463959, -0.2709207534790039, 0.5304198265075684, 0.33278903365135193,
  -0.27750566601753235, -0.4850849211215973, 0.3829227685928345, -0.43066033720970154,
  -0.30333253741264343, 0.029453527182340622, -0.13852930068969727, -0.20599909126758575,
  -0.8747666478157043, 0.06913592666387558, 0.011149246245622635, -0.17013059556484222,
  0.10334345698356628, 0.025437256321310997, 0.1083860769867897, -0.25329408049583435,
  -0.1418771594762802, -0.3519604802131653, -0.28077778220176697, 0.19891232252120972,
  -0.010423489846289158, 0.46947377920150757, 0.4924940764904022, 0.21701838076114655,
  0.4043354094028473, -0.3336455523967743, -0.677024245262146, -0.2615078389644623,
  -0.11462506651878357, -0.11720225214958191, 0.30455437302589417, -0.059578850865364075,
  -0.11925093829631805, -0.23121854662895203, 0.3928089439868927, 0.1995200663805008,
  -0.24561698734760284, -0.1623574197292328, -0.42627209424972534, -0.31894201040267944,
  0.0019917774479836226, -0.23869939148426056, -0.28715264797210693, -0.2896569073200226,
  -0.08181077986955643, -0.5091144442558289, -0.027614301070570946, 0.15763111412525177,
  -0.25245407223701477, 0.42237403988838196, -0.7505914568901062, -0.8247219324111938,
  0.41773316264152527, -0.06685817986726761, -0.550284206867218, 0.710330069065094,
  0.01082362700253725, 0.39965903759002686, -0.20277917385101318, 0.021463744342327118,
  -0.3998686969280243, 0.269975870847702, -0.5086089968681335, 0.22822687029838562,
  0.024017024785280228, 0.2240821123123169, 0.5837929844856262, -0.011867555789649487,
  -0.014608592726290226, 0.2815878987312317, 0.11927530914545059, -1.2054189443588257,
  -0.44327107071876526, -0.5454992055892944, -0.1017640084028244, -0.19826290011405945,
  0.18024542927742004, 0.27767181396484375, -0.009456886909902096, -0.1045796200633049,
  -0.16817231476306915, -0.21329687535762787, 0.2924773693084717, 0.5611851215362549,
  1.125368356704712, 0.20945559442043304, 0.3555207848548889, 0.9192137122154236,
  0.3355156481266022, 0.274406760931015, 0.17354422807693481, 0.0838925763964653,
  -1.3118151426315308, -0.3489246666431427, -0.14166469871997833, -0.08192519098520279,
  0.40982121229171753, -0.08435326814651489, 0.5432270765304565, 0.28488990664482117,
  -0.004153421614319086, 0.26091453433036804, 0.3283204734325409, -0.13887158036231995,
  0.08526135236024857, 0.1945962905883789, 0.2519283890724182, 0.1270274966955185,
  -0.05580460652709007, 0.1899356245994568, 0.15064549446105957, 0.021065372973680496,
  0.3908067047595978, -0.1801908165216446, 0.25740548968315125, 0.47649872303009033,
  -0.5436288118362427, -0.5138265490531921, 0.4562048316001892, -0.18897871673107147,
  -0.12454184889793396, -0.6258190870285034, -0.17284877598285675, 0.6591488718986511,
  0.12218747287988663, -0.054589077830314636, 0.22895638644695282, 0.01113871205598116,
  -0.40482500195503235, 0.14310789108276367, -0.04281425103545189, -0.08042599260807037,
  -0.015033835545182228, 0.10435783863067627, -0.17610187828540802, 0.06362958252429962,
  -0.14182992279529572, 0.06718778610229492, -0.05316547676920891, 0.17612867057323456,
  -0.11660654097795486, 0.1272314041852951, 0.7474830150604248, 0.22206445038318634,
  -0.5584816932678223, 0.03780476376414299, 0.0777953714132309, -0.19455429911613464,
  -0.034416601061820984, -0.04215575009584427, -0.2173997312784195, -0.3675360679626465,
  -0.15639524161815643, 0.0966498926281929, -0.00751859275624156, 0.3460385501384735,
  -0.19385094940662384, 0.253470778465271, 0.13870543241500854, -0.7063990831375122,
  0.18108831346035004, 0.32516005635261536, -0.10915575176477432, 0.16827180981636047,
  -0.08699005097150803, -0.05467025563120842, -0.8771167397499084, 0.12378159910440445,
  -0.20647938549518585, -0.6678637266159058, 0.577402651309967, 0.2605645954608917,
  0.1328524351119995, -0.15661326050758362, -0.7565972805023193, 0.9181864261627197,
  -0.4737176299095154, 0.39233243465423584, 0.39493685960769653, -0.2440718561410904,
  0.5546819567680359, -0.2571359872817993, 1.2264686822891235, 0.04386548697948456,
  -0.16333797574043274, -0.0569428913295269, 0.1939672827720642, -0.04158579930663109,
  -0.14544174075126648, 0.1903754323720932, 0.13598647713661194, 0.08492403477430344,
  0.09489903599023819, 0.13984860479831696, 0.03379629924893379, 0.06525963544845581,
  0.21247060596942902, 0.2527983784675598, 0.08631029725074768, 0.0501042865216732,
  -0.17529694736003876, 0.06671009212732315, 0.3360680937767029, 0.05263715237379074,
];

const B1: readonly number[] = [
  0.7619491219520569, 1.6240170001983643, 0.0024491397198289633, -0.4677213728427887,
  0.6534162163734436, -0.6701990365982056, 0.8643561601638794, 0.37073877453804016,
  -0.626215934753418, -0.07359026372432709, -0.8092583417892456, 0.7906018495559692,
  -0.09831201285123825, -0.3477170467376709, 0.5044927597045898, -0.4479547142982483,
  0.01342004630714655, 1.3206044435501099, 0.3595246970653534, -0.25512364506721497,
  1.1120665073394775, -0.4424247145652771, 0.5031126737594604, 0.32575276494026184,
];

const W2: readonly number[] = [
  0.20397493243217468, 0.42033979296684265, -0.4224012494087219, -0.018889591097831726,
  -0.28022733330726624, 0.42063459753990173, 0.4945434033870697, -0.28071558475494385,
  0.27851372957229614, -0.440279096364975, -0.250349760055542, -0.31380796432495117,
  -0.3489999771118164, -0.25682711601257324, -0.6203188896179199, 0.21741026639938354,
  0.6015488505363464, 0.37345919013023376, 0.2819979786872864, -0.23573945462703705,
  0.9324043989181519, -0.5711848139762878, 0.38638946413993835, -0.04521350562572479,
];

const B2 = 0.4107273817062378;

export const CONVERGED_MLP_V3_SPEC = {
  version: CONVERGED_MLP_V3_VERSION,
  inputDim: INPUT_DIM,
  hiddenDim: HIDDEN_DIM,
  params: 553,
  alpha: ALPHA,
  whitenComponents: WHITEN_COMPONENTS,
  whitenOversample: WHITEN_OVERSAMPLE,
  whitenMaxSamples: WHITEN_MAX_SAMPLES,
  whitenIterations: WHITEN_SUBSPACE_ITERS,
  rocchioTopK: ROCCHIO_TOP_K,
  rocchioBeta: ROCCHIO_BETA,
  baseFeatureIndices: BASE_FEATURE_INDICES,
  featureNames: FEATURE_NAMES,
} as const;

export interface WhiteningBasis {
  readonly mu: Float32Array;
  readonly pcs: readonly Float32Array[];
}

interface CachedSoaBasis {
  readonly basisVersion: number;
  readonly basisAliveCount: number;
  readonly basis: WhiteningBasis;
  readonly muNormSq: number;
  readonly muPcDots: readonly number[];
  invNormVersion: number;
  readonly invNorms: Map<string, number>;
}

const SOA_WHITEN_CACHE = new WeakMap<SegmentedVectorSoa, CachedSoaBasis>();

function shouldRefitSoaBasis(cached: CachedSoaBasis, soa: SegmentedVectorSoa): boolean {
  const mutationDelta = Math.abs(soa.mutationVersion - cached.basisVersion);
  const countDelta = Math.abs(soa.aliveCount - cached.basisAliveCount);
  const drift = Math.max(mutationDelta, countDelta);
  if (drift === 0) return false;
  if (cached.basisAliveCount < WHITEN_MIN_DRIFT_ROWS) return true;
  const threshold = Math.max(
    WHITEN_MIN_DRIFT_ROWS,
    Math.floor(cached.basisAliveCount * WHITEN_DRIFT_FRACTION),
  );
  return drift >= threshold;
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>, dim: number): number {
  let sum = 0;
  for (let d = 0; d < dim; d++) sum += a[d]! * b[d]!;
  return sum;
}

function normalizeVec(src: ArrayLike<number>, dim: number): Float32Array {
  const out = new Float32Array(dim);
  let sumSq = 0;
  for (let d = 0; d < dim; d++) {
    const v = src[d]!;
    out[d] = v;
    sumSq += v * v;
  }
  const inv = sumSq > 1e-12 ? 1 / Math.sqrt(sumSq) : 0;
  if (inv > 0) for (let d = 0; d < dim; d++) out[d] = out[d]! * inv;
  return out;
}

function standardizeValid(scores: Float64Array, valid: Uint8Array): Float64Array {
  const n = scores.length;
  let count = 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    if (!valid[i]) continue;
    sum += scores[i]!;
    count += 1;
  }
  const mean = count > 0 ? sum / count : 0;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    if (!valid[i]) continue;
    const diff = scores[i]! - mean;
    sq += diff * diff;
  }
  const std = Math.sqrt(count > 0 ? sq / count : 1) || 1;
  // Every caller owns this score column. Its raw values die at this pass.
  for (let i = 0; i < n; i++) {
    scores[i] = valid[i] ? (scores[i]! - mean) / std : 0;
  }
  return scores;
}

interface SampleVec {
  readonly flat: Float32Array;
  readonly offset: number;
}

function dotAt(flat: Float32Array, offset: number, other: ArrayLike<number>, dim: number): number {
  let sum = 0;
  for (let d = 0; d < dim; d++) sum += flat[offset + d]! * other[d]!;
  return sum;
}

function orthonormalizeCols(cols: readonly Float64Array[], dim: number): Float32Array[] {
  const basis: Float64Array[] = [];
  const work = new Float64Array(dim);
  for (const col of cols) {
    work.set(col);
    for (let pass = 0; pass < 2; pass++) {
      for (const prev of basis) {
        const p = dot(work, prev, dim);
        for (let d = 0; d < dim; d++) work[d] = work[d]! - p * prev[d]!;
      }
    }
    const normSq = dot(work, work, dim);
    if (normSq < EPS_NORM_SQ) continue;
    const inv = 1 / Math.sqrt(normSq);
    const unit = new Float64Array(dim);
    for (let d = 0; d < dim; d++) unit[d] = work[d]! * inv;
    basis.push(unit);
  }
  return basis.map((u) => Float32Array.from(u));
}

function applyCovToBasis(
  samples: readonly SampleVec[],
  mu: Float32Array,
  q: readonly Float32Array[],
  dim: number,
): Float64Array[] {
  const k = q.length;
  const muDots = q.map((col) => dot(mu, col, dim));
  const y = Array.from({ length: k }, () => new Float64Array(dim));
  const proj = new Float64Array(k);
  const projSum = new Float64Array(k);

  for (const { flat, offset } of samples) {
    for (let j = 0; j < k; j++) {
      const p = dotAt(flat, offset, q[j]!, dim) - muDots[j]!;
      proj[j] = p;
      projSum[j] = projSum[j]! + p;
    }
    for (let j = 0; j < k; j++) {
      const pj = proj[j]!;
      if (pj === 0) continue;
      const dst = y[j]!;
      for (let d = 0; d < dim; d++) dst[d] = dst[d]! + pj * flat[offset + d]!;
    }
  }
  for (let j = 0; j < k; j++) {
    const s = projSum[j]!;
    if (s === 0) continue;
    const dst = y[j]!;
    for (let d = 0; d < dim; d++) dst[d] = dst[d]! - s * mu[d]!;
  }
  return y;
}

function jacobiRotatePair(a: Float64Array, v: Float64Array, k: number, p: number, q: number): void {
  const apq = a[p * k + q]!;
  if (Math.abs(apq) < 1e-14) return;
  const app = a[p * k + p]!;
  const aqq = a[q * k + q]!;
  const tau = (aqq - app) / (2 * apq);
  const t =
    tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
  const c = 1 / Math.sqrt(1 + t * t);
  const s = t * c;
  a[p * k + p] = app - t * apq;
  a[q * k + q] = aqq + t * apq;
  a[p * k + q] = 0;
  a[q * k + p] = 0;
  for (let r = 0; r < k; r++) {
    if (r !== p && r !== q) {
      const arp = a[r * k + p]!;
      const arq = a[r * k + q]!;
      a[r * k + p] = c * arp - s * arq;
      a[p * k + r] = a[r * k + p]!;
      a[r * k + q] = s * arp + c * arq;
      a[q * k + r] = a[r * k + q]!;
    }
    const vrp = v[r * k + p]!;
    const vrq = v[r * k + q]!;
    v[r * k + p] = c * vrp - s * vrq;
    v[r * k + q] = s * vrp + c * vrq;
  }
}

function jacobiEigenSymmetric(a: Float64Array, k: number): { evals: number[]; evecs: number[][] } {
  const v = new Float64Array(k * k);
  for (let i = 0; i < k; i++) v[i * k + i] = 1;
  for (let sweep = 0; sweep < JACOBI_MAX_SWEEPS; sweep++) {
    let maxOff = 0;
    for (let p = 0; p < k; p++) {
      for (let q = p + 1; q < k; q++) {
        const absApq = Math.abs(a[p * k + q]!);
        if (absApq > maxOff) maxOff = absApq;
        jacobiRotatePair(a, v, k, p, q);
      }
    }
    if (maxOff < 1e-12) break;
  }
  const order = Array.from({ length: k }, (_, i) => i).sort(
    (i, j) => a[j * k + j]! - a[i * k + i]! || i - j,
  );
  return {
    evals: order.map((idx) => a[idx * k + idx]!),
    evecs: order.map((col) => Array.from({ length: k }, (_, row) => v[row * k + col]!)),
  };
}

function liftTopPcs(
  samples: readonly SampleVec[],
  mu: Float32Array,
  q: readonly Float32Array[],
  dim: number,
  r: number,
): Float32Array[] {
  const bk = q.length;
  const muDots = q.map((col) => dot(mu, col, dim));
  const b = new Float64Array(bk * bk);
  const z = new Float64Array(bk);
  for (const { flat, offset } of samples) {
    for (let j = 0; j < bk; j++) z[j] = dotAt(flat, offset, q[j]!, dim) - muDots[j]!;
    for (let i = 0; i < bk; i++) {
      for (let j = i; j < bk; j++) b[i * bk + j] = b[i * bk + j]! + z[i]! * z[j]!;
    }
  }
  for (let i = 0; i < bk; i++) {
    for (let j = 0; j < i; j++) b[i * bk + j] = b[j * bk + i]!;
  }
  const { evals, evecs } = jacobiEigenSymmetric(b, bk);
  const pcs: Float32Array[] = [];
  const lifted = new Float64Array(dim);
  for (let c = 0; c < Math.min(r, bk); c++) {
    if (evals[c]! <= EPS_NORM_SQ) break;
    lifted.fill(0);
    const ev = evecs[c]!;
    for (let j = 0; j < bk; j++) {
      const w = ev[j]!;
      const col = q[j]!;
      for (let d = 0; d < dim; d++) lifted[d] = lifted[d]! + w * col[d]!;
    }
    const unit = normalizeVec(lifted, dim);
    if (dot(unit, unit, dim) >= EPS_NORM_SQ) pcs.push(unit);
  }
  return pcs;
}

function fitBasisFromSamples(
  samples: readonly SampleVec[],
  dim: number,
  r: number,
  iters: number,
  precomputedMu?: Float32Array,
): WhiteningBasis {
  const m = samples.length;
  if (m < 2 || dim < 1) return { mu: new Float32Array(dim), pcs: [] };
  let mu = precomputedMu;
  if (!mu) {
    const muAcc = new Float64Array(dim);
    for (const { flat, offset } of samples) {
      for (let d = 0; d < dim; d++) muAcc[d] = muAcc[d]! + flat[offset + d]!;
    }
    mu = new Float32Array(dim);
    for (let d = 0; d < dim; d++) mu[d] = muAcc[d]! / m;
  }
  const targetR = Math.min(r, m - 1, dim);
  const k = Math.min(r + WHITEN_OVERSAMPLE, m - 1, dim);
  if (targetR === 0 || k === 0) return { mu, pcs: [] };

  const initCols = Array.from({ length: k }, (_, c) => {
    const col = new Float64Array(dim);
    for (let d = 0; d < dim; d++) col[d] = Math.sin((d + 1) * (c + 1) * 1.6180339);
    return col;
  });
  let q = orthonormalizeCols(initCols, dim);
  for (let it = 0; it < iters; it++) {
    const y = applyCovToBasis(samples, mu, q, dim);
    q = orthonormalizeCols(y, dim);
    if (q.length === 0) return { mu, pcs: [] };
  }
  return { mu, pcs: liftTopPcs(samples, mu, q, dim, targetR) };
}

function sampleSoaVectors(soa: SegmentedVectorSoa, maxSamples: number): SampleVec[] {
  const n = soa.aliveCount;
  const take = Math.min(n, maxSamples);
  const samples: SampleVec[] = [];
  if (take <= 0) return samples;
  let seen = 0;
  let nextPick = 0;
  soa.forEachAliveVector((flat, offset) => {
    if (samples.length < take && seen === nextPick) {
      samples.push({ flat, offset });
      const idx = samples.length;
      nextPick = idx < take ? Math.floor((idx * n) / take) : n;
    }
    seen += 1;
  });
  return samples;
}

/** Compute deterministic All-but-the-Top PCA whitening basis on unit-normalized vectors. */
export function computeWhiteningBasis(
  vecs: readonly Float32Array[],
  dim: number,
  r = WHITEN_COMPONENTS,
  iters = WHITEN_SUBSPACE_ITERS,
): WhiteningBasis {
  const n = vecs.length;
  if (n <= r + 1 || dim < 1) return { mu: new Float32Array(dim), pcs: [] };
  const take = Math.min(n, WHITEN_MAX_SAMPLES);
  const samples: SampleVec[] = new Array(take);
  for (let i = 0; i < take; i++) {
    const idx = take === n ? i : Math.floor((i * n) / take);
    samples[i] = { flat: vecs[idx]!, offset: 0 };
  }
  return fitBasisFromSamples(samples, dim, r, iters);
}

function getSoaWhiteningEntry(soa: SegmentedVectorSoa): CachedSoaBasis {
  const cached = SOA_WHITEN_CACHE.get(soa);
  if (cached && !shouldRefitSoaBasis(cached, soa)) {
    if (cached.invNormVersion !== soa.mutationVersion) {
      cached.invNorms.clear();
      cached.invNormVersion = soa.mutationVersion;
    }
    return cached;
  }
  const n = soa.aliveCount;
  const dim = soa.dimensions;
  let basis: WhiteningBasis;
  if (n <= WHITEN_COMPONENTS + 1) {
    basis = { mu: new Float32Array(dim), pcs: [] };
  } else {
    const samples = sampleSoaVectors(soa, WHITEN_MAX_SAMPLES);
    basis = fitBasisFromSamples(samples, dim, WHITEN_COMPONENTS, WHITEN_SUBSPACE_ITERS);
  }
  const entry: CachedSoaBasis = {
    basisVersion: soa.mutationVersion,
    basisAliveCount: n,
    basis,
    muNormSq: dot(basis.mu, basis.mu, dim),
    muPcDots: basis.pcs.map((u) => dot(basis.mu, u, dim)),
    invNormVersion: soa.mutationVersion,
    invNorms: new Map(),
  };
  SOA_WHITEN_CACHE.set(soa, entry);
  return entry;
}

function whitenVector(v: Float32Array, basis: WhiteningBasis, dim: number): Float32Array {
  const out = new Float32Array(dim);
  const { mu, pcs } = basis;
  for (let d = 0; d < dim; d++) out[d] = v[d]! - mu[d]!;
  for (const u of pcs) {
    const p = dot(out, u, dim);
    for (let d = 0; d < dim; d++) out[d] = out[d]! - p * u[d]!;
  }
  return normalizeVec(out, dim);
}

function whitenInvNorm(
  v: Float32Array,
  basis: WhiteningBasis,
  muNormSq: number,
  muPcDots: readonly number[],
  dim: number,
): number {
  const { mu, pcs } = basis;
  let projSq = 0;
  for (let j = 0; j < pcs.length; j++) {
    const p = dot(v, pcs[j]!, dim) - muPcDots[j]!;
    projSq += p * p;
  }
  let vNormSq = 0;
  let vDotMu = 0;
  for (let d = 0; d < dim; d++) {
    const x = v[d]!;
    vNormSq += x * x;
    vDotMu += x * mu[d]!;
  }
  const resSq = vNormSq - 2 * vDotMu + muNormSq - projSq;
  const res = resSq > 1e-12 ? Math.sqrt(resSq) : 0;
  return res > 1e-6 ? 1 / res : 0;
}

function collectCandidateVectors(
  context: RerankContext,
  dim: number,
): Array<Float32Array | undefined> {
  const { candidates, vectorSoa, feedbackVectors } = context;
  const out = new Array<Float32Array | undefined>(candidates.length);
  if (vectorSoa && vectorSoa.dimensions === dim) {
    for (let i = 0; i < candidates.length; i++) {
      out[i] = vectorSoa.getNormalizedRow(candidates[i]!.id);
    }
    return out;
  }
  if (!feedbackVectors) return out;
  for (let i = 0; i < candidates.length; i++) {
    const raw = feedbackVectors.get(candidates[i]!.id);
    if (raw && raw.length === dim) out[i] = normalizeVec(raw, dim);
  }
  return out;
}

/** Snapshot a cached SoA whitening basis and per-candidate invNorms for zero-copy worker offload. */
export function snapshotWhiteningFrame(
  soa: SegmentedVectorSoa,
  candidates: readonly RerankCandidate[],
  dim: number,
): { readonly frame: WhiteningFrame; readonly transferables: ArrayBuffer[] } | undefined {
  if (soa.dimensions !== dim || candidates.length <= WHITEN_COMPONENTS + 1) return undefined;
  const entry = getSoaWhiteningEntry(soa);
  const pcCount = entry.basis.pcs.length;
  if (pcCount === 0) return undefined;
  const mu = new Float32Array(entry.basis.mu);
  const pcsFlat = new Float32Array(pcCount * dim);
  for (let k = 0; k < pcCount; k++) pcsFlat.set(entry.basis.pcs[k]!, k * dim);
  const muPcDots = Float64Array.from(entry.muPcDots);
  const invNorms = new Float64Array(candidates.length);
  for (let i = 0; i < candidates.length; i++) {
    const cached = entry.invNorms.get(candidates[i]!.id);
    invNorms[i] = cached === undefined ? Number.NaN : cached;
  }
  return {
    frame: { dim, pcCount, mu, pcsFlat, muPcDots, invNorms },
    transferables: [mu.buffer, pcsFlat.buffer, muPcDots.buffer, invNorms.buffer],
  };
}

interface ResolvedWhitening {
  readonly basis: WhiteningBasis;
  readonly muNormSq: number;
  readonly muPcDots: readonly number[];
  readonly invNorms?: Map<string, number>;
  readonly invNormArray?: Float64Array;
}

function resolveWhiteningFrame(frame: WhiteningFrame): ResolvedWhitening {
  const { dim, pcCount, mu, pcsFlat, muPcDots, invNorms } = frame;
  const pcs = new Array<Float32Array>(pcCount);
  for (let k = 0; k < pcCount; k++) pcs[k] = pcsFlat.subarray(k * dim, (k + 1) * dim);
  return {
    basis: { mu, pcs },
    muNormSq: dot(mu, mu, dim),
    muPcDots: Array.from(muPcDots),
    invNormArray: invNorms,
  };
}

function resolveWhitening(
  context: RerankContext,
  vecs: readonly (Float32Array | undefined)[],
  dim: number,
): ResolvedWhitening | undefined {
  if (context.whiteningFrame && context.whiteningFrame.dim === dim) {
    return resolveWhiteningFrame(context.whiteningFrame);
  }
  const basisSoa = context.whiteningSoa ?? context.vectorSoa;
  if (basisSoa && basisSoa.dimensions === dim) {
    return getSoaWhiteningEntry(basisSoa);
  }
  const present: Float32Array[] = [];
  for (const v of vecs) if (v) present.push(v);
  if (present.length <= WHITEN_COMPONENTS + 1) return undefined;
  const basis = computeWhiteningBasis(present, dim, WHITEN_COMPONENTS, WHITEN_SUBSPACE_ITERS);
  return {
    basis,
    muNormSq: dot(basis.mu, basis.mu, dim),
    muPcDots: basis.pcs.map((u) => dot(basis.mu, u, dim)),
  };
}

function standardizePrecomputedWhite(
  candidates: readonly RerankCandidate[],
  precomputed: Pick<ReadonlyMap<string, number>, "get">,
): Float64Array {
  const n = candidates.length;
  const valid = new Uint8Array(n);
  const scores = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const s = precomputed.get(candidates[i]!.id);
    if (s !== undefined && Number.isFinite(s)) {
      valid[i] = 1;
      scores[i] = s;
    }
  }
  return standardizeValid(scores, valid);
}

function lookupOrComputeInvNorm(
  v: Float32Array,
  id: string,
  index: number,
  resolved: ResolvedWhitening,
  dim: number,
): number {
  const pre = resolved.invNormArray ? resolved.invNormArray[index]! : Number.NaN;
  let invNorm = Number.isNaN(pre) ? resolved.invNorms?.get(id) : pre;
  if (invNorm === undefined) {
    invNorm = whitenInvNorm(v, resolved.basis, resolved.muNormSq, resolved.muPcDots, dim);
    resolved.invNorms?.set(id, invNorm);
  }
  return invNorm;
}

/**
 * Compute z-scored All-but-the-Top (r = 5) corpus PCA whitened cosine scores.
 * Uses precomputed DataFusion scores when available, otherwise evaluates via the exact
 * algebraic identity `(dot(qWhite, v) - dot(qWhite, mu)) / ||P(v - mu)||`.
 */
export function computeWhitenedScores(
  context: RerankContext,
  preloaded?: readonly (Float32Array | undefined)[],
): Float64Array {
  const n = context.candidates.length;
  const qRaw = context.queryVector;
  if (!qRaw || qRaw.length === 0 || n <= WHITEN_COMPONENTS + 1) return new Float64Array(n);
  if (context.precomputedWhiteScores) {
    return standardizePrecomputedWhite(context.candidates, context.precomputedWhiteScores);
  }
  const dim = qRaw.length;
  if (dim <= WHITEN_COMPONENTS) return new Float64Array(n);
  const vecs = preloaded ?? collectCandidateVectors(context, dim);
  const resolved = resolveWhitening(context, vecs, dim);
  if (!resolved || resolved.basis.pcs.length === 0) return new Float64Array(n);
  const qWhite = whitenVector(normalizeVec(qRaw, dim), resolved.basis, dim);
  const qWhiteDotMu = dot(qWhite, resolved.basis.mu, dim);
  const valid = new Uint8Array(n);
  const scores = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const v = vecs[i];
    if (!v) continue;
    const invNorm = lookupOrComputeInvNorm(v, context.candidates[i]!.id, i, resolved, dim);
    valid[i] = 1;
    scores[i] = (dot(qWhite, v, dim) - qWhiteDotMu) * invNorm;
  }
  return standardizeValid(scores, valid);
}

// Only feedback probes are bounded. Preserve the candidate order on ties.
// The default hybrid path already arrives sorted, so after filling the prefix
// each remaining row costs one comparison. Unordered inputs merge exactly.
function rocchioPrefix(
  candidates: readonly RerankCandidate[],
  k: number,
  vecs?: readonly (Float32Array | undefined)[],
): number[] {
  const best: number[] = [];
  for (let i = 0; i < candidates.length; i++) {
    if (vecs && !vecs[i]) continue;
    const score = candidates[i]!.combinedScore;
    if (best.length === k && score <= candidates[best[k - 1]!]!.combinedScore) continue;
    let j = best.length;
    while (j > 0 && score > candidates[best[j - 1]!]!.combinedScore) {
      if (j < k) best[j] = best[j - 1]!;
      j--;
    }
    best[j] = i;
  }
  return best;
}

function buildRocchioQuery(
  candidates: readonly RerankCandidate[],
  anchors: readonly number[],
  vecAt: (index: number) => Float32Array,
  qRaw: Float32Array,
  dim: number,
): Float32Array {
  const qUnit = normalizeVec(qRaw, dim);
  let maxScore = -Infinity;
  for (const idx of anchors) {
    const s = candidates[idx]!.combinedScore;
    if (s > maxScore) maxScore = s;
  }
  let weightSum = 0;
  const weights = anchors.map((idx) => {
    const w = Math.exp(candidates[idx]!.combinedScore - maxScore);
    weightSum += w;
    return w;
  });
  const muPrf = new Float64Array(dim);
  const invSum = 1 / (weightSum || 1);
  for (let k = 0; k < anchors.length; k++) {
    const v = vecAt(anchors[k]!);
    const w = weights[k]! * invSum;
    for (let d = 0; d < dim; d++) muPrf[d] = muPrf[d]! + w * v[d]!;
  }
  const qPrfRaw = new Float32Array(dim);
  for (let d = 0; d < dim; d++) qPrfRaw[d] = qUnit[d]! + ROCCHIO_BETA * muPrf[d]!;
  return normalizeVec(qPrfRaw, dim);
}

export function prepareRocchioProbe(context: RerankContext): RerankContext["rocchioProbe"] {
  const { candidates, datafusionVectors, queryVector: qRaw } = context;
  if (!datafusionVectors || !qRaw?.length || context.vectorSoa || context.feedbackVectors) return;
  const dim = qRaw.length;
  const order = rocchioPrefix(candidates, ROCCHIO_TOP_K * 4);
  const anchors: number[] = [];
  const anchorVecs = new Map<number, Float32Array>();
  const probeLimit = order.length;
  for (
    let start = 0;
    start < probeLimit && anchors.length < ROCCHIO_TOP_K;
    start += ROCCHIO_TOP_K
  ) {
    const probe = order.slice(start, start + ROCCHIO_TOP_K);
    const fetched = datafusionVectors.getVectorsByIds(probe.map((idx) => candidates[idx]!.id));
    for (const idx of probe) {
      const raw = fetched.get(candidates[idx]!.id);
      if (!raw || raw.length !== dim) continue;
      anchorVecs.set(idx, normalizeVec(raw, dim));
      anchors.push(idx);
      if (anchors.length >= ROCCHIO_TOP_K) break;
    }
  }
  if (anchors.length === 0) return;
  return {
    query: buildRocchioQuery(candidates, anchors, (idx) => anchorVecs.get(idx)!, qRaw, dim),
  };
}

function computeRocchioWithDataFusion(context: RerankContext): Float64Array {
  const n = context.candidates.length;
  const probe = context.rocchioProbe ?? prepareRocchioProbe(context);
  if (!probe || !context.datafusionVectors) return new Float64Array(n);
  const rawScores =
    probe.scores ??
    context.datafusionVectors.scoreQueryForIds(
      probe.query,
      context.candidates.map((c) => c.id),
    );
  const valid = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(rawScores[i]!)) valid[i] = 1;
  }
  return standardizeValid(rawScores, valid);
}

/**
 * Compute z-scored Rocchio pseudo-relevance feedback cosine scores using the
 * softmax-weighted centroid of the top-5 valid f0 candidates (beta = 0.35).
 * Returns all zeros when queryVector is absent or no valid vectors exist.
 */
export function computeRocchioScores(
  context: RerankContext,
  preloaded?: readonly (Float32Array | undefined)[],
): Float64Array {
  const { candidates, queryVector: qRaw } = context;
  const n = candidates.length;
  if (!qRaw || qRaw.length === 0 || n === 0) return new Float64Array(n);
  if (!preloaded && !context.vectorSoa && !context.feedbackVectors && context.datafusionVectors) {
    return computeRocchioWithDataFusion(context);
  }
  const dim = qRaw.length;
  const vecs = preloaded ?? collectCandidateVectors(context, dim);
  const anchors = rocchioPrefix(candidates, ROCCHIO_TOP_K, vecs);
  if (anchors.length === 0) return new Float64Array(n);
  const qPrf = buildRocchioQuery(candidates, anchors, (idx) => vecs[idx]!, qRaw, dim);

  const valid = new Uint8Array(n);
  const scores = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const v = vecs[i];
    if (!v) continue;
    valid[i] = 1;
    scores[i] = dot(qPrf, v, dim);
  }
  return standardizeValid(scores, valid);
}

function clampZ(raw: number, col: number): number {
  const finite = Number.isFinite(raw) ? raw : 0;
  const z = (finite - FEATURE_MEAN[col]!) * FEATURE_INV_STD[col]!;
  return z > 4 ? 4 : z < -4 ? -4 : z;
}

function scoreHiddenLayer(norm: Float64Array): number {
  let logit = B2;
  for (let h = 0; h < HIDDEN_DIM; h++) {
    const rowOff = h * INPUT_DIM;
    let acc = B1[h]!;
    for (let j = 0; j < INPUT_DIM; j++) acc += W1_FLAT[rowOff + j]! * norm[j]!;
    logit += W2[h]! * Math.tanh(acc);
  }
  return ALPHA * Math.tanh(logit);
}

/**
 * Create a per-query bounded residual evaluator for the 21x24 dual-view MLP.
 * Computes zWhite5 and zRocchio once per query and evaluates candidate rows lazily.
 */
export function createMlpV3Residual(
  matrix: ConvergedInput,
  context: RerankContext,
): (index: number) => number {
  const qRaw = context.queryVector;
  const hasLocalVectors = Boolean(context.vectorSoa || context.feedbackVectors);
  const vecs =
    hasLocalVectors && qRaw && qRaw.length > 0
      ? collectCandidateVectors(context, qRaw.length)
      : undefined;
  const zWhite5 = computeWhitenedScores(context, vecs);
  const zRocchio = computeRocchioScores(context, vecs);
  const scratchRow = "data" in matrix ? undefined : new Float64Array(CONVERGED_FEATURE_DIM);
  const norm = new Float64Array(INPUT_DIM);

  return (index: number): number => {
    let source: Float64Array;
    let baseOffset: number;
    if ("data" in matrix) {
      source = matrix.data;
      baseOffset = index * CONVERGED_FEATURE_DIM;
    } else {
      matrix.write(index, scratchRow!, 0, true);
      source = scratchRow!;
      baseOffset = 0;
    }
    for (let j = 0; j < BASE_COUNT; j++) {
      norm[j] = clampZ(source[baseOffset + BASE_FEATURE_INDICES[j]!]!, j);
    }
    norm[BASE_COUNT] = clampZ(zWhite5[index]!, BASE_COUNT);
    norm[BASE_COUNT + 1] = clampZ(zRocchio[index]!, BASE_COUNT + 1);
    return scoreHiddenLayer(norm);
  };
}
