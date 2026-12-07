"""Import the frozen R26 model and its synthetic verification cases."""
import hashlib
import json
import sys
from pathlib import Path

sys.dont_write_bytecode = True
VERSION = "r26.3"
MODEL_SHA256 = "8bf10c42f9ebe70f04d973fb1e2b438d2434513a4567409a8864b8f5c2d15f7a"
REFERENCE_SHA256 = "06042b6df4e8ed3ce289b3e0531da752c679c900d17d94388c2d30663320f676"


TARGETS_SHA256 = "8db80e0698be703d44666645efe62cce318730dfa9aa7cf1cf5ef220d157dd97"


def list_targets(study, questions):
    raw = (study / "targets.json").read_bytes()
    if hashlib.sha256(raw).hexdigest() != TARGETS_SHA256:
        raise ValueError("List target fingerprint mismatch")
    source = json.loads(raw)
    targets = {}
    for key, row in source["factors"].items():
        record = {k: row[k] for k in ("role", "edges", "bar", "ticks", "tick_labels", "edge_rule", "engine_edges") if k in row}
        question = "lifting_frequency" if key == "lifting" else key
        choices = []
        for label, tone in source["choices"].get(question, []):
            code = questions[question]["options"][label]
            healthy = tone == "at target" or (key != "lifting" and tone == "takes years off")
            choices.append(dict(value=code, text=label, healthy=healthy))
        if not choices and row["bar"] is None:
            better = (row.get("better_region") or {}).get("options", [])
            values = row["ticks"]
            if key == "visits_household":
                values = [f"{v}_{household}" for v in questions["visit_frequency"]["options"].values()
                          for household in ("shared", "alone") if f"{v}_{household}" in values]
            choices = [dict(value=v, healthy=v in row["edges"] or v in better) for v in values]
        if key in ("smoking", "health"):
            choices = [dict(value=v, text=label, healthy=v in row["edges"] or (key == "smoking" and label == "Former"))
                       for v, label in zip(row["ticks"], row["tick_labels"])]
        if key == "vision":
            choices = [dict(value=v, healthy=v in row["edges"]) for v in row["ticks"]]
        if choices:
            record["choices"] = choices
        elif len(row["edges"]) == 2 and row["edges"][0] == row["edges"][1] and row["role"] not in ("history", "descriptive"):
            region = row.get("better_region") or {}
            if set(region) in ({"above"}, {"below"}):
                boundary = next(iter(region.values()))
                if isinstance(boundary, (int, float)) or boundary == "current reference":
                    record["better_region"] = region
        targets[key] = record
    return targets


def release_cases(study):
    receipt = json.loads((study / "qa/freeze.json").read_bytes())
    if receipt["version"] != VERSION:
        raise ValueError(f"Expected frozen release {VERSION}")
    digest = hashlib.sha256()
    for path in sorted((study / "model").iterdir()):
        if path.is_file():
            digest.update(path.name.encode() + b"\0" + path.read_bytes())
    if digest.hexdigest() != receipt["model_content_sha256"] or digest.hexdigest() != MODEL_SHA256:
        raise ValueError("Frozen model fingerprint mismatch")
    raw = (study / "reference.json").read_bytes()
    if hashlib.sha256(raw).hexdigest() != receipt["reference_sha256"] or receipt["reference_sha256"] != REFERENCE_SHA256:
        raise ValueError("Frozen reference fingerprint mismatch")
    golden = {p.name: json.loads(p.read_bytes()) for p in sorted((study / "golden").glob("*.json"))}
    if golden != json.loads(raw):
        raise ValueError("Golden files differ from frozen reference")
    cases = [row for rows in golden.values() for row in rows]
    if not (len(cases) == len({r["case"] for r in cases}) == receipt["reference_histories"] == 3286
            and len(golden.get("round25.json", [])) == 147
            and len(golden.get("round26.json", [])) == 98
            and len(golden.get("round261.json", [])) == 768
            and len(golden.get("round262.json", [])) == 360
            and len(golden.get("round263.json", [])) == receipt["new_reference_histories"] == 842):
        raise ValueError("Expected 3286 distinct cases, including 147 R25, 98 R26, 768 R26.1, 360 R26.2 and 842 R26.3 histories")
    if not all(any(r["history"].values()) and r["expected"]["version"] == VERSION for r in cases):
        raise ValueError(f"Every history must be nonempty and scored with {VERSION}")
    return cases


def main(study):
    cases = release_cases(study)
    sys.path.insert(0, str(study / "model"))
    import age
    from hazard import BACKGROUND

    if age.M["version"] != VERSION:
        raise ValueError(f"Expected frozen release {VERSION}")

    web = Path(__file__).resolve().parents[2]
    def write(path, data):
        path.write_text(json.dumps(data, allow_nan=False, ensure_ascii=False, separators=(",", ":")) + "\n")

    keys = ("grade", "unit", "curve", "shrinkage", "log_floor", "minimum", "valid_range",
            "resolution", "age_range", "requires", "method_key", "method_weights", "peer_comparison")
    catalog = {}
    for key, row in age.CAT["factors"].items():
        if row["status"] == "scorable":
            catalog[key] = {k: row[k] for k in keys if k in row}
            catalog[key]["source"] = age.CAT["sources"][row["sources"][0]]["url"]
    model = {k: age.M[k] for k in ("version", "knots", "prob", "ref", "grip_ref")}
    model.update(coef=age.M["fit"]["coef"], strength=age.M["fit"]["strength"],
                 fields={k: dict(zip(("group","unit","min","max","low","high","transform"), v)) for k,v in age.FIELDS.items()},
                 hip=age.HIP, daily=age.D, unlock=age.UNLOCK, clinical_fit=age.CF,
                 clinical_ranks=age.CLINICAL_RANKS,
                 lipids={k: dict(zip(("min","max","target","step","ratio","quality"), v)) for k,v in age.clinical.CFG["lipid"].items()},
                 candidates={k: dict(zip(("group","unit","min","max","target","step","sign"), v)) for k,v in age.clinical.CFG["candidates"].items()},
                 caps=age.clinical.CFG["caps"], lpa_molar=age.clinical.CFG["lpa_molar"], policy=age.POLICY, ordinal=age.ORDINAL, catalog=catalog,
                 overlap=age.CAT["overlap"], optional=sorted(age.OPTIONAL), labs=age.LAB,
                 feeds=age.CONFIG, extra_context=age.EXTRA_CONTEXT, bridges=age.BRIDGES,
                 completion=age.COMPLETION, display=age.FACTOR_TEXT, extra_ranks=age.EXTRA_RANKS,
                 background={k: BACKGROUND[k] for k in ("accident_fraction","young_panel","historical")},
                 calibration=age.CAL, reference=age.TABLE)
    model.update(conditioning_cap=age.doses.CAT["overlap"]["absolute_log_caps"]["conditioning"]["max_abs_log"],
                 display_weights=age.doses.EXTRA, step_center=age.doses.STEP_LOG_CENTER,
                 dose_curves={k: v["curve"] for k,v in age.doses.CAT["factors"].items()
                             if k in ("bmi","hba1c","hs_crp","steps","mvpa_device","egfr","fasting_glucose")},
                 landmark=age.projection.FIT, bootstrap=age.projection.BOOT, projection=age.projection.POL,
                 coverage=age.coverage_inputs.PARAMS, evidence=age.evidence_inputs.PARAMS,
                 panel=age.panel.FIT, standalone=age.panel.STANDALONE, creatinine_reference=age.panel.CREATININE, combine=age.combine_context.CFG)
    model["targets"] = list_targets(study, age.evidence_inputs.QUESTIONS)
    model["policy"]["protocol"]["member_entered_home_cuff_assumed_validated"] = True
    # Frozen behaviour.session and zones both validate measured session minutes against this interval.
    model["policy"]["protocol"]["session_minutes"] = [1, 480]
    write(web / "src/lib/health-you/engine/model.json", model)
    # The canonical action and the scorer share a frozen, versioned closed-choice vocabulary.
    action_contract = web.parents[1] / "packages/contracts/src/member-action.ts"
    source = action_contract.read_text()
    begin = "// BEGIN generated version-one habit questions\n"
    start = source.index(begin) + len(begin)
    end = source.index("// END generated version-one habit questions", start)
    choices = json.dumps(age.evidence_inputs.QUESTIONS, ensure_ascii=False, indent=2)
    action_contract.write_text(source[:start] + "export const habitQuestionsV1 = " + choices + " as const;\n" + source[end:])
    write(web / "test/fixtures/health-you/reference.json", cases)

    # The legacy ledger lists differences. Also retain the frozen outcome for each
    # unchanged scenario so the web test checks all six contexts for every label.
    work = study.parent / "work-r25"
    sys.path.insert(0, str(work))
    from personas import DAY, member

    watch = {sex: member(i)[3] for i, sex in enumerate(("female", "male"), 6)}
    legacy = []
    for entry in json.loads((work / "legacy-replay.json").read_bytes()):
        key, label, code = (entry[k] for k in ("key", "label", "code"))
        changes = {(x["context"], x["sex"]): x["after"] for x in entry["effects"]}
        row = dict(date=DAY, form="murph-habits-v1", topic=key, answer=label)
        if age.evidence_inputs.choice(row, key, label)["answer"] != code:
            raise ValueError("Legacy code mismatch")
        outcomes = []
        for context in ("alone", "attested", "watch"):
            for sex in ("female", "male"):
                base = watch[sex] if context == "watch" else dict(age=66, sex=sex, joined=DAY)
                attests = age.evidence_inputs.FACTORS[key]["requires"] if context == "attested" else {}
                result = age.from_raw(dict(base, checkins=[*base.get("checkins", []), {**row, **attests}]), DAY)
                factor = result["factors"].get(key, {})
                outcome = [factor.get("value"), factor.get("years"), result["biological_age"]]
                if changes.get((context, sex), outcome) != outcome:
                    raise ValueError("Legacy scenario differs from replay ledger")
                outcomes.append(outcome)
        legacy.append(dict(key=key, label=label, code=code, outcomes=outcomes))
    if len(legacy) != 161:
        raise ValueError("Expected 161 historical choices")
    # R26 replays the R25 vocabulary with no lifting report, never, and weekly lifting.
    lifting_replay = []
    for entry in json.loads((study / "qa/legacy.json").read_bytes()):
        key, label, code = (entry[k] for k in ("key", "label", "code"))
        answer = dict(date=DAY, reported_at=DAY, source="member-assessment", form="murph-habits-v1",
                      answerKey=key, topic=key, answer=label)
        if age.evidence_inputs.choice(answer, key, label)["answer"] != code:
            raise ValueError("R26 replay code mismatch")
        outcomes = []
        for sex in ("female", "male"):
            for dose in (None, "never", "1–2/week"):
                rows = [answer, dict(date=DAY, serious_disease=False, smoking="never")]
                if dose:
                    rows.append(dict(date=DAY, method_verified=True, lifting=dose))
                result = age.from_raw(dict(age=60, sex=sex, joined=DAY, checkins=rows), DAY)
                years = {k: v["years"] for k, v in result["factors"].items()}
                outcomes.append([result["biological_age"], years])
        lifting_replay.append(dict(key=key, label=label, code=code, outcomes=outcomes))
    if not len(lifting_replay) == len({(r["key"], r["label"]) for r in lifting_replay}) == 239:
        raise ValueError("Expected 239 distinct prior labels")
    inherited = study / "qa/inherited"
    forms = web / "test/fixtures/health-you/forms.json"
    write(forms, dict(date=DAY, watch=watch, legacy=legacy, lifting_replay=lifting_replay,
                      derivations=json.loads((inherited / "derivation-checks.json").read_bytes()),
                      question_counts=json.loads((inherited / "question-counts.json").read_bytes())))


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
