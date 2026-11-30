import { lookup } from "./engine/model";

/**
 * What a blood marker is and what moves it, for its page. Keyed by the lab
 * catalog's key. "Lowers it" and "Raises it" name what moves the reading
 * itself, causes and changes alike, never what moves the age.
 */
export interface MarkerCopy {
  whatItIs: string;
  whatLowersIt?: string;
  whatRaisesIt?: string;
}

function copy(whatItIs: string, whatLowersIt?: string, whatRaisesIt?: string): MarkerCopy {
  return { whatItIs, ...(whatLowersIt && { whatLowersIt }), ...(whatRaisesIt && { whatRaisesIt }) };
}

const ldl = copy(
  "LDL carries cholesterol to your cells. When there's too much, it can build up in artery walls, so lower is usually better for your heart.",
  "Swapping saturated fat for olive oil, nuts and fish, more fibre, and medicines like statins.",
  "Saturated fat, an underactive thyroid, some medicines, and genes that run in families.",
);
const egfr = copy(
  "eGFR estimates how much blood your kidneys filter each minute. Labs work it out from a blood marker, usually creatinine, with your age and sex.",
  "Dehydration, some medicines, and kidney problems. It also slowly falls with age.",
  "Drinking enough when you were dehydrated. When it's worked out from creatinine, having less muscle raises it too.",
);
const triglycerideMoves = [
  "Less sugar, refined carbs and alcohol, regular exercise, and losing extra weight.",
  "Eating shortly before the test, sugar, alcohol, extra body weight, and high blood sugar.",
] as const;
const apobMoves = [
  "The changes that lower LDL: less saturated fat, more fibre, and medicines like statins.",
  "Saturated fat, extra body weight, high blood sugar, and genes that run in families.",
] as const;
const hemoglobinMoves = [
  "Low iron, B12 or folate, blood loss, heavy periods, and pregnancy.",
  "Dehydration, smoking, living at altitude, and testosterone.",
] as const;
const neutrophilMoves = [
  "Some viral infections and medicines. Some people run low all their life with no problem.",
  "Bacterial infection, stress, steroids, smoking, and hard exercise.",
] as const;
const lymphocyteMoves = [
  "Stress, steroids, some infections, and some medicines.",
  "Viral infections, like a cold or mono.",
] as const;
const monocyteMoves = ["Steroids and some medicines.", "Getting over an infection, and long-lasting inflammation."] as const;
const eosinophilMoves = ["Steroids and stress.", "Allergies, asthma, eczema, some medicines, and parasites."] as const;
const urineAlbuminMoves = [
  "Keeping blood pressure and blood sugar in range, and some blood pressure medicines.",
  "Hard exercise, fever or infection, high blood pressure, high blood sugar, and kidney damage.",
] as const;
const omega3Moves = ["Eating little fish.", "Fatty fish like salmon or sardines, and fish oil."] as const;
const calciumMoves = [
  "Low vitamin D, low albumin, and low magnesium.",
  "Dehydration, lots of calcium or vitamin D from supplements, and an overactive parathyroid gland.",
] as const;

const markers: Record<string, MarkerCopy> = {
  // Blood fats
  "total-cholesterol": copy(
    "Total cholesterol is all the cholesterol in your blood, carried by LDL, HDL and other particles. Your body uses it to build cells and hormones.",
    "Less saturated fat, more fibre, regular exercise, and medicines like statins.",
    "Saturated fat, extra body weight, an underactive thyroid, and genes that run in families.",
  ),
  "ldl-c": ldl,
  "ldl-calculated": ldl,
  "ldl-chol-calc-nih": ldl,
  "hdl-c": copy(
    "HDL carries extra cholesterol away from your arteries and back to your liver.",
    "Smoking, extra body weight, little exercise, and high blood sugar.",
    "Regular exercise, stopping smoking, and losing extra weight.",
  ),
  triglycerides: copy(
    "Triglycerides are fats in your blood that store energy from food you don't use right away.",
    ...triglycerideMoves,
  ),
  "non-hdl-cholesterol": copy(
    "Non-HDL is your total cholesterol minus HDL. It counts the cholesterol in every particle that can build up in your arteries.",
    ldl.whatLowersIt,
    "Saturated fat, extra body weight, high triglycerides, and genes that run in families.",
  ),
  "cholesterol-hdl-ratio": copy(
    "This divides your total cholesterol by your HDL. Lower means more of your cholesterol is the kind that leaves your arteries.",
    "Raising HDL with exercise, or lowering LDL with food changes or medicine.",
    "Higher LDL, lower HDL, smoking, and extra body weight.",
  ),
  "vldl-cholesterol-calculated": copy(
    "VLDL carries triglycerides from your liver into your blood. Labs usually work it out from your triglycerides.",
    ...triglycerideMoves,
  ),
  apob: copy(
    "ApoB is a protein on each particle that carries cholesterol into artery walls, one per particle, so its level tracks how many of those particles you have.",
    ...apobMoves,
  ),
  "lipoprotein-a": copy(
    "Lp(a) is a cholesterol-carrying particle whose level is set mostly by your genes. A high level adds to heart risk, and most people only need it tested once.",
    "Food and exercise barely change it. A few medicines lower it, and more are being studied.",
    "Mostly your genes. Kidney disease and menopause can raise it too.",
  ),
  "ldl-particle-number": copy(
    "This counts your LDL particles. More particles can mean more cholesterol entering artery walls, even when LDL cholesterol looks fine.",
    ...apobMoves,
  ),
  "ldl-small-particles": copy(
    "This counts your small, dense LDL particles, from an advanced cholesterol test.",
    "Less sugar and refined carbs, regular exercise, and losing extra weight.",
    "High triglycerides, high blood sugar, and extra weight around the waist.",
  ),
  "ldl-medium-particles": copy("This counts your medium-sized LDL particles, from an advanced cholesterol test."),
  "ldl-large-particles": copy("This counts your large LDL particles, from an advanced cholesterol test."),
  "ldl-peak-size": copy("This is the most common size of your LDL particles, from an advanced cholesterol test."),

  // Blood sugar
  glucose: copy(
    "Glucose is the sugar in your blood and your body's main fuel. Fasting results are the easiest to compare.",
    "Regular exercise, losing extra weight, fewer refined carbs, and diabetes medicines.",
    "Eating before the test, stress, illness, poor sleep, steroids, and diabetes.",
  ),
  hba1c: copy(
    "A1c shows your average blood sugar over the past 2 to 3 months. It's the share of hemoglobin in your red blood cells with sugar stuck to it.",
    "Regular exercise, losing extra weight, fewer refined carbs, and diabetes medicines. Recent blood loss can lower it too.",
    "Higher blood sugar over time. Low iron can also raise it with no change in your sugar.",
  ),
  insulin: copy(
    "Insulin is the hormone that moves sugar from your blood into your cells. A high fasting level can be an early sign your body needs more of it to do that job.",
    "Regular exercise, losing extra weight, and fewer refined carbs.",
    "Eating before the test, extra body weight, sitting most of the day, and insulin resistance.",
  ),
  "c-peptide": copy(
    "C-peptide is made in step with insulin, so it shows how much insulin your pancreas makes.",
    "Fasting, and conditions where the pancreas makes less insulin.",
    "Eating before the test, insulin resistance, and kidney problems.",
  ),

  // Kidney
  creatinine: copy(
    "Creatinine is a waste product from your muscles. Your kidneys filter it out, so it's used to check how well they work.",
    "Having less muscle, and pregnancy.",
    "More muscle, a big meat meal or hard exercise before the test, dehydration, creatine supplements, and kidney problems.",
  ),
  egfr,
  "egfr-ckd-epi": egfr,
  "gfr-mdrd-af-amer": egfr,
  "gfr-mdrd-non-af-amer": egfr,
  "blood-urea-nitrogen": copy(
    "BUN measures urea, a waste product made when your body breaks down protein. Your kidneys clear it from your blood.",
    "Eating little protein, drinking lots of fluid, and some liver problems.",
    "A high-protein diet, dehydration, some medicines, and kidney problems.",
  ),
  "bun-creatinine-ratio": copy(
    "This compares your urea nitrogen with your creatinine. It helps tell dehydration apart from kidney problems.",
    "Eating little protein, and some liver problems.",
    "Dehydration, a high-protein diet, and some medicines.",
  ),
  "uric-acid": copy(
    "Uric acid is a waste product from breaking down purines, found in your cells and in foods like red meat and seafood. A high level can cause gout.",
    "Less alcohol, red meat, seafood and sugary drinks, losing extra weight, and some medicines.",
    "Alcohol, red meat, seafood, sugary drinks, dehydration, water pills, and kidney problems.",
  ),
  "urine-albumin-random-without-creatinine": copy(
    "This measures albumin, a protein, in a urine sample. Healthy kidneys keep almost all of it in your blood.",
    ...urineAlbuminMoves,
  ),
  "urine-protein": copy(
    "This measures protein in a urine sample. Healthy kidneys keep almost all protein in your blood.",
    ...urineAlbuminMoves,
  ),

  // Liver
  alt: copy(
    "ALT is an enzyme found mostly in your liver. It leaks into your blood when liver cells are irritated or damaged.",
    "Losing extra weight, less alcohol, and less sugar.",
    "Fat in the liver, alcohol, some medicines and supplements, hard exercise, and hepatitis.",
  ),
  ast: copy(
    "AST is an enzyme found in your liver, muscles and heart. It rises when those cells are damaged.",
    "Losing extra weight, and less alcohol.",
    "Hard exercise, alcohol, fat in the liver, some medicines, and muscle injury.",
  ),
  ggt: copy(
    "GGT is an enzyme found mostly in your liver and bile ducts. It's very sensitive to alcohol.",
    "Less or no alcohol, losing extra weight, and stopping smoking.",
    "Alcohol, fat in the liver, some medicines, smoking, and blocked bile ducts.",
  ),
  "alkaline-phosphatase": copy(
    "ALP is an enzyme found mostly in your liver and bones. It runs higher while bones are growing or healing.",
    "Low zinc or magnesium, and some medicines, like estrogen.",
    "Bone growth or healing, pregnancy, blocked bile ducts, and some liver and bone conditions.",
  ),
  "total-bilirubin": copy(
    "Bilirubin is a yellow pigment made when old red blood cells break down. Your liver clears it into bile.",
    "Some medicines. A low level is rarely a concern.",
    "Fasting, illness, Gilbert's syndrome (a common, harmless trait), and liver or bile duct problems.",
  ),
  albumin: copy(
    "Albumin is the main protein in your blood. Your liver makes it, and it keeps fluid inside your blood vessels.",
    "Illness or inflammation, too little protein, and liver or kidney problems.",
    "Dehydration. It rarely runs high for other reasons.",
  ),
  "total-globulin": copy(
    "Globulins are proteins made by your liver and immune system. They include the antibodies that fight infection and proteins that carry hormones and minerals in your blood.",
    "Too little protein in your diet, or some liver and kidney problems.",
    "An infection or inflammation, as your body makes more antibodies.",
  ),
  "total-protein": copy(
    "Total protein adds up albumin and globulins, the two main groups of proteins in your blood.",
    "Too little protein, and liver or kidney problems.",
    "Dehydration, and long-lasting infection or inflammation.",
  ),
  "albumin-globulin-ratio": copy(
    "This compares albumin with globulins, the two main groups of proteins in your blood.",
    "Infection or inflammation that raises globulins, and liver or kidney problems that lower albumin.",
    "Dehydration, or a low level of antibodies.",
  ),
  fib4: copy(
    "FIB-4 is a score worked out from your age, AST, ALT and platelets. It estimates how likely scarring in the liver is.",
    "A lower AST, which can come with less alcohol and losing extra weight.",
    "It rises with age, a higher AST, and fewer platelets.",
  ),
  ldh: copy(
    "LDH is an enzyme found in almost every tissue. It rises when cells are damaged anywhere in the body.",
    undefined,
    "Hard exercise, muscle injury, a blood sample that broke down before testing, and many illnesses.",
  ),

  // Blood counts
  "white-blood-cell-count": copy(
    "White blood cells fight infection. This counts every kind together.",
    "Some viral infections, some medicines, and conditions of the bone marrow. Some people run low all their life with no problem.",
    "Infection, stress, smoking, steroids, and hard exercise.",
  ),
  "red-blood-cell-count": copy(
    "Red blood cells carry oxygen from your lungs to the rest of your body.",
    ...hemoglobinMoves,
  ),
  hemoglobin: copy(
    "Hemoglobin is the protein in red blood cells that carries oxygen. A low level is called anemia.",
    ...hemoglobinMoves,
  ),
  hematocrit: copy("Hematocrit is the share of your blood made up of red blood cells.", ...hemoglobinMoves),
  "platelet-count": copy(
    "Platelets are small cells that help your blood clot.",
    "Some viral infections, heavy drinking, some medicines, and liver problems.",
    "Infection or inflammation, low iron, and recovering from bleeding.",
  ),
  "mean-corpuscular-volume": copy(
    "MCV is the average size of your red blood cells.",
    "Low iron, and inherited traits like thalassemia.",
    "Low B12 or folate, alcohol, some medicines, and an underactive thyroid.",
  ),
  "mean-corpuscular-hemoglobin": copy(
    "MCH is the average amount of hemoglobin in each red blood cell.",
    "Low iron, and inherited traits like thalassemia.",
    "Low B12 or folate.",
  ),
  "mean-corpuscular-hemoglobin-concentration": copy(
    "MCHC is how concentrated the hemoglobin is inside your red blood cells.",
    "Low iron.",
    "A few inherited red cell conditions. It's rarely high.",
  ),
  "red-cell-distribution-width": copy(
    "RDW measures how much your red blood cells vary in size. A high RDW can be an early sign of low iron, B12 or folate.",
    undefined,
    "Low iron, B12 or folate, recent blood loss, and some long-lasting illnesses.",
  ),
  "mean-platelet-volume": copy("MPV is the average size of your platelets. New platelets are larger."),
  "neutrophil-percentage": copy(
    "This is the share of your white blood cells that are neutrophils, the first to fight bacterial infections.",
    ...neutrophilMoves,
  ),
  "absolute-neutrophils": copy(
    "Neutrophils are the most common white blood cells and the first to fight bacterial infections.",
    ...neutrophilMoves,
  ),
  "lymphocyte-percentage": copy(
    "This is the share of your white blood cells that are lymphocytes, which fight viruses and make antibodies.",
    ...lymphocyteMoves,
  ),
  "absolute-lymphocytes": copy(
    "Lymphocytes are white blood cells that fight viruses and make antibodies.",
    ...lymphocyteMoves,
  ),
  "monocyte-percentage": copy(
    "This is the share of your white blood cells that are monocytes, which clean up germs and damaged cells.",
    ...monocyteMoves,
  ),
  "absolute-monocytes": copy("Monocytes are white blood cells that clean up germs and damaged cells.", ...monocyteMoves),
  "eosinophil-percentage": copy(
    "This is the share of your white blood cells that are eosinophils, which respond to allergies and parasites.",
    ...eosinophilMoves,
  ),
  "absolute-eosinophils": copy(
    "Eosinophils are white blood cells that respond to allergies and parasites.",
    ...eosinophilMoves,
  ),
  "basophil-percentage": copy(
    "This is the share of your white blood cells that are basophils, the rarest kind. They release histamine in allergic reactions.",
    undefined,
    "Allergies, and some long-lasting conditions.",
  ),
  "absolute-basophils": copy(
    "Basophils are the rarest white blood cells. They release histamine in allergic reactions.",
    undefined,
    "Allergies, and some long-lasting conditions.",
  ),
  "immature-granulocyte-percentage": copy(
    "This is the share of your white blood cells that are still young. A few show up when your body makes more to fight something.",
    undefined,
    "Infection, inflammation, pregnancy, and steroids.",
  ),
  "absolute-immature-granulocytes": copy(
    "Immature granulocytes are young white blood cells. A few show up when your body makes more to fight something.",
    undefined,
    "Infection, inflammation, pregnancy, and steroids.",
  ),

  // Salts and minerals
  sodium: copy(
    "Sodium is a salt that keeps the right amount of water in and around your cells.",
    "Drinking a lot of water, especially during long exercise, water pills, and some medicines.",
    "Dehydration, and sweating a lot without drinking enough.",
  ),
  potassium: copy(
    "Potassium is a salt that keeps your heart and muscles working normally.",
    "Water pills, vomiting or diarrhea, and too little potassium in food.",
    "A blood sample that broke down before testing, some blood pressure medicines, and kidney problems.",
  ),
  chloride: copy(
    "Chloride is a salt that works with sodium to balance the water and acid in your body.",
    "Vomiting, water pills, and drinking a lot of water.",
    "Dehydration, diarrhea, and some kidney problems.",
  ),
  "carbon-dioxide": copy(
    "This mostly measures bicarbonate, which keeps your blood from getting too acidic.",
    "Diarrhea, kidney problems, and breathing fast.",
    "Vomiting, water pills, and some lung conditions.",
  ),
  "anion-gap": copy(
    "The anion gap is worked out from your sodium, chloride and bicarbonate. It helps check your blood's acid balance.",
    "Low albumin.",
    "Dehydration, and conditions that make the blood more acidic.",
  ),
  calcium: copy(
    "Calcium builds bones and helps your nerves, muscles and heart work. Your body keeps the level in your blood in a tight range.",
    ...calciumMoves,
  ),
  "adjusted-calcium": copy(
    "This is your calcium adjusted for albumin, the protein that carries much of it in your blood, so a low or high albumin doesn't skew it.",
    "Low vitamin D, low magnesium, kidney problems, and an underactive parathyroid gland.",
    "Lots of calcium or vitamin D from supplements, and an overactive parathyroid gland.",
  ),
  phosphate: copy(
    "Phosphate is a mineral that works with calcium to build bones and helps your cells make energy.",
    "Heavy drinking, some antacids, and low vitamin D.",
    "Kidney problems, and lots of vitamin D.",
  ),
  "magnesium-rbc": copy(
    "This measures the magnesium inside your red blood cells. Magnesium helps your muscles, nerves and heart rhythm.",
    "Alcohol, diarrhea, some medicines like acid reflux pills and water pills, and too little in food.",
    "Supplements, and kidney problems.",
  ),
  zinc: copy(
    "Zinc is a mineral your immune system needs, and it helps wounds heal.",
    "Too little in food, gut problems, alcohol, and illness.",
    "Supplements.",
  ),

  // Iron
  iron: copy(
    "This measures the iron in your blood right now. It changes over the day and after meals, so ferritin is a better sign of your stores.",
    "Low iron stores, blood loss, heavy periods, and inflammation.",
    "An iron supplement or a meat-heavy meal before the test, and inherited conditions that store too much iron.",
  ),
  ferritin: copy(
    "Ferritin is the protein that stores iron. Your level shows how much iron you have saved up.",
    "Blood loss, heavy periods, giving blood often, and too little iron in food.",
    "Infection or inflammation, alcohol, fat in the liver, and an inherited condition that stores too much iron.",
  ),
  "iron-saturation": copy(
    "This is the share of transferrin, your blood's iron carrier, that is holding iron.",
    "Low iron stores, and inflammation.",
    "Iron supplements, and an inherited condition that stores too much iron.",
  ),
  "total-iron-binding-capacity": copy(
    "TIBC shows how much iron your blood could carry. It goes up when your body is short of iron.",
    "Inflammation, too little protein, and liver problems.",
    "Low iron, pregnancy, and birth control pills.",
  ),

  // Vitamins
  "vitamin-d": copy(
    "This is the usual test of your vitamin D stores. Vitamin D helps you absorb calcium for your bones.",
    "Little sun, darker skin, extra body weight, and winter.",
    "Sun on your skin, supplements, and fatty fish.",
  ),
  "methylmalonic-acid": copy(
    "MMA builds up when your body is short of vitamin B12, so it's a sensitive check of your B12.",
    "B12 from food, supplements or shots.",
    "Low B12, and kidney problems.",
  ),
  homocysteine: copy(
    "Homocysteine is an amino acid your body breaks down using B12, folate and B6. A high level is linked with heart and blood vessel disease.",
    "Enough folate, B12 and B6 from food or supplements.",
    "Low folate or B12, kidney problems, smoking, some medicines, and inherited traits.",
  ),

  // Inflammation
  "hs-crp": copy(
    "hs-CRP is a protein your liver makes when there's inflammation in your body. A cold, an injury or a hard workout can raise it for a few days.",
    "Regular exercise, losing extra weight, stopping smoking, and some medicines like statins.",
    "Recent illness or injury, hard exercise, smoking, extra body weight, and long-lasting inflammation.",
  ),

  // Thyroid
  "thyroid-stimulating-hormone": copy(
    "TSH is the signal your brain sends to tell your thyroid to work. When the thyroid is slow, TSH goes up.",
    "An overactive thyroid, too much thyroid medicine, and biotin supplements, which can throw off the test.",
    "An underactive thyroid, getting over an illness, and some medicines.",
  ),
  "free-t4": copy(
    "Free T4 is the main hormone your thyroid makes. It sets how fast your body uses energy.",
    "An underactive thyroid.",
    "An overactive thyroid, too much thyroid medicine, and biotin supplements, which can throw off the test.",
  ),
  "free-t3": copy(
    "Free T3 is the active form of thyroid hormone. Most of it is made from T4 in your body's tissues.",
    "Illness, fasting, and an underactive thyroid.",
    "An overactive thyroid, and too much thyroid medicine.",
  ),
  "thyroid-peroxidase-antibodies": copy(
    "These antibodies target an enzyme in your thyroid. They're the most common sign of Hashimoto's, an autoimmune thyroid condition.",
    undefined,
    "Autoimmune thyroid conditions. Some people have them for years with a thyroid that works normally.",
  ),
  "thyroglobulin-antibodies": copy(
    "These antibodies target thyroglobulin, a protein your thyroid uses to make its hormones.",
    undefined,
    "Autoimmune thyroid conditions.",
  ),

  // Hormones
  "total-testosterone": copy(
    "Testosterone is the main male sex hormone. Women make it too, in smaller amounts. It's highest in the morning.",
    "Poor sleep, extra body weight, heavy drinking, opioids, illness, and age.",
    "Losing extra weight, better sleep, and testosterone treatment. In women, polycystic ovary syndrome can raise it.",
  ),
  "free-testosterone": copy(
    "Free testosterone is the part not held by proteins in your blood, so it's free to act on your body.",
    "More SHBG, extra body weight, poor sleep, and age.",
    "Less SHBG, and testosterone treatment. In women, polycystic ovary syndrome can raise it.",
  ),
  estradiol: copy(
    "Estradiol is the main form of estrogen. In women it rises and falls across the cycle.",
    "Menopause, very low body fat, and hard training.",
    "Ovulation, pregnancy, hormone treatment, and in men, extra body fat.",
  ),
  "sex-hormone-binding-globulin": copy(
    "SHBG is a protein that carries sex hormones in your blood. More SHBG leaves less testosterone and estrogen free to act.",
    "Extra body weight, high insulin, an underactive thyroid, and testosterone treatment.",
    "Age, estrogen or birth control pills, an overactive thyroid, and liver problems.",
  ),
  "follicle-stimulating-hormone": copy(
    "FSH is a hormone from your brain that tells the ovaries or testes to make eggs or sperm.",
    "Hormone treatments, including birth control pills and testosterone, and pregnancy.",
    "Menopause, and ovaries or testes that are working less.",
  ),
  "luteinizing-hormone": copy(
    "LH is a hormone from your brain that triggers ovulation and tells the testes to make testosterone.",
    "Hormone treatments, including birth control pills and testosterone, and stress.",
    "Ovulation, menopause, and ovaries or testes that are working less.",
  ),
  prolactin: copy(
    "Prolactin is the hormone that makes breast milk. It runs higher in pregnancy and while breastfeeding.",
    undefined,
    "Pregnancy, breastfeeding, stress or poor sleep before the test, some medicines, and an underactive thyroid.",
  ),
  cortisol: copy(
    "Cortisol is your main stress hormone. It's highest in the morning and lowest at night, so the time of the test matters.",
    "Steroid medicines, which make your body make less of its own.",
    "Stress, illness, poor sleep, birth control pills, and pregnancy.",
  ),
  "dhea-sulfate": copy(
    "DHEA-S is a hormone made mostly by your adrenal glands. Your body turns it into testosterone and estrogen.",
    "Age, steroid medicines, and long illness.",
    "DHEA supplements. In women, polycystic ovary syndrome can raise it.",
  ),

  // Omega fats
  "omega-3-total-omegacheck": copy(
    "This is the share of the fats in your blood that are omega-3s, from fish and some plants.",
    ...omega3Moves,
  ),
  "omegacheck-total": copy(
    "This is the share of the fats in your blood that are omega-3s, from fish and some plants.",
    ...omega3Moves,
  ),
  epa: copy("EPA is an omega-3 fat found mostly in fatty fish.", ...omega3Moves),
  dha: copy("DHA is an omega-3 fat found in fatty fish. Your brain and eyes use a lot of it.", ...omega3Moves),
  dpa: copy("DPA is an omega-3 fat found in fish. Your body also makes it from EPA.", ...omega3Moves),
  "omega-6-total": copy(
    "This is the share of the fats in your blood that are omega-6s, mostly from vegetable oils, nuts and seeds.",
    "Less vegetable oil.",
    "Vegetable oils, nuts and seeds.",
  ),
  "omega-6-3-ratio": copy(
    "This compares your omega-6 fats with your omega-3s. Lower means more omega-3.",
    "More fatty fish or fish oil.",
    "Lots of vegetable oil and little fish.",
  ),
  "arachidonic-acid": copy("Arachidonic acid is an omega-6 fat your body uses to make signals for inflammation and healing."),
  "arachidonic-acid-epa-ratio": copy(
    "This compares arachidonic acid, an omega-6 fat, with EPA, an omega-3.",
    "More fatty fish or fish oil.",
    "Little fish in your diet.",
  ),
  "linoleic-acid": copy(
    "Linoleic acid is the main omega-6 fat in food, from vegetable oils, nuts and seeds.",
    undefined,
    "Vegetable oils, nuts and seeds.",
  ),

  // Other
  "creatine-kinase": copy(
    "CK is an enzyme in your muscles. It leaks into your blood when muscles work hard or are hurt.",
    "Rest, and having less muscle.",
    "Hard or new exercise, muscle injury, more muscle, and statins in some people.",
  ),
  "psa-total": copy(
    "PSA is a protein made by the prostate. It can rise with an enlarged prostate, irritation or cancer, so it's read with your age and history.",
    "Some prostate medicines, like finasteride.",
    "An enlarged prostate, infection, recent ejaculation or cycling, and prostate cancer.",
  ),
  "psa-free": copy("Free PSA is the part of your PSA that isn't held by proteins in your blood."),
  "psa-percent-free": copy(
    "This is the share of your PSA that's free. A higher share is more often from a harmless enlarged prostate.",
  ),
  "poc-troponin-i": copy(
    "Troponin is a protein released when heart muscle is strained or damaged. It's mainly used to check for a heart attack.",
    undefined,
    "Heart muscle strain or damage. Very hard exercise and kidney problems can raise it too.",
  ),
  "rheumatoid-factor": copy(
    "Rheumatoid factor is an antibody often found in rheumatoid arthritis. Healthy people can have it too, more often with age.",
    undefined,
    "Rheumatoid arthritis, other autoimmune conditions, long infections, and age.",
  ),
  lead: copy(
    "This measures lead in your blood. No level of lead is known to be safe.",
    "Removing the source. It falls slowly over months.",
    "Old paint, some water pipes, some jobs and hobbies, and some imported products.",
  ),
  mercury: copy(
    "This measures mercury in your blood, which mostly comes from fish.",
    "Choosing smaller fish, like salmon and sardines.",
    "Large fish like swordfish, shark and some tuna.",
  ),
};

export function markerCopy(key: string): MarkerCopy | undefined {
  return lookup(markers, key);
}
