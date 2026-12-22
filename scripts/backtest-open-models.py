"""Offline walk-forward comparison of operating-day models. Output is aggregate only."""

import argparse
from datetime import date
import json
import os
from pathlib import Path
import subprocess

# Limit native thread pools for several small chronological fits.
os.environ.setdefault("OMP_NUM_THREADS", "1")
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import numpy as np
from scipy.optimize import minimize
from scipy.special import expit, logit
from sklearn.ensemble import (
    ExtraTreesClassifier,
    GradientBoostingClassifier,
    RandomForestClassifier,
)
from sklearn.linear_model import LogisticRegression
from sklearn.naive_bayes import GaussianNB
from sklearn.neighbors import KNeighborsClassifier
from sklearn.neural_network import MLPClassifier
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import PolynomialFeatures, StandardScaler
from sklearn.svm import SVC

ROOT = Path(__file__).resolve().parents[1]
HOURS = (6, 12, 18, 21, 24, 27)
V2_READY_ON = "2026-10-01"
DAY = 86_400_000
EPOCH = date(1970, 1, 1)

NODE_REPLAY = """
import { readFileSync } from 'node:fs';
import { openingReplay } from './scripts/backtest-open.js';
const [path, from, to, labels, ...excluded] = process.argv.slice(1);
const read = (name) => JSON.parse(readFileSync(name, 'utf8'));
console.log(JSON.stringify(openingReplay(read(path), {
  from, to, labels: labels ? read(labels) : [], excluded,
})));
"""


def replay(args):
    cmd = [
        "node",
        "--input-type=module",
        "-e",
        NODE_REPLAY,
        str(Path(args.input).resolve()),
        args.from_date,
        args.to_date,
        str(Path(args.labels).resolve()) if args.labels else "",
        *args.exclude,
    ]
    result = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, check=False)
    if result.returncode:
        raise SystemExit(
            "履歴の再現に失敗しました。入力形式と両アカウントの収録期間を確認してください。"
        )
    return json.loads(result.stdout)


def ordinal(value):
    return (date.fromisoformat(value) - EPOCH).days


def origin(row):
    return (row["at"] + 3 * 3_600_000) // DAY


def probabilities(p):
    return np.clip(p, 0.01, 0.99)


def available_days(rows, first):
    return {
        ordinal(row["date"]): row["y"]
        for row in rows
        if row["observedAt"] is not None
        and row["observedAt"] <= first * DAY - 3 * 3_600_000
        and ordinal(row["date"]) < first
    }


def state_features(row, days):
    start = origin(row)
    target = ordinal(row["date"])
    active = sorted((d, y) for d, y in days.items() if d < start)
    last_day, last = active[-1] if active else (start - 14, 0.5)
    rates = []
    for half_life in (7, 21, 56):
        samples = [(2 ** (-(start - d) / half_life), y) for d, y in active]
        rates.append(
            (2 + sum(w * y for w, y in samples)) / (4 + sum(w for w, _ in samples))
        )
    previous = 0.5
    previous_day = active[0][0] if active else start
    for d, y in active:
        prior = 0.5 + (previous - 0.5) * 0.86 ** (d - previous_day)
        busy = (0.82 if y else 0.18) * prior
        slow = (0.34 if y else 0.66) * (1 - prior)
        previous = busy / (busy + slow)
        previous_day = d
    hmm = 0.34 + 0.48 * (0.5 + (previous - 0.5) * 0.86 ** (target - previous_day))
    week_yes = sum(y for d, y in active if (target - d) % 7 == 0)
    week_n = sum((target - d) % 7 == 0 for d, _ in active)
    weekday = (week_yes + 5 * rates[1]) / (week_n + 5)
    return (*rates, min(14, start - last_day) / 14, last, weekday, hmm)


def features(rows, all_rows):
    # A training row gets the labels that would have been available at its own origin.
    by_origin = {
        day: available_days(all_rows, day) for day in {origin(r) for r in rows}
    }
    matrix = []
    for row in rows:
        c = row["context"]
        day = ordinal(row["date"])
        angle = 2 * np.pi * (day + 4) / 7
        hour = (row["hour"] - 6) / 21 if not row["horizon"] else 0
        matrix.append(
            [
                np.sin(angle),
                np.cos(angle),
                hour,
                row["horizon"] / 6,
                c["observedRate"],
                c["recentRate"],
                c["weekdayRate"],
                c["gap"] / 14,
                float(c["activity"]),
                float(c["prepAge"] is not None),
                (c["prepAge"] or 0) / 240,
                hour * (not c["activity"]),
                *state_features(row, by_origin[origin(row)]),
            ]
        )
    return np.array(matrix)


def state(row):
    if row["context"] is None:
        return "announced"
    c = row["context"]
    if c["prepAge"] is not None:
        return "prep"
    return "activity" if c["activity"] else "quiet"


def evidence_model(rows, fit_mask, tests, priors, mode):
    """Update operating odds using empirical probability of observed evidence."""
    train = [r for r, use in zip(rows, fit_mask) if use and not r["horizon"]]
    first_notice = [{}, {}]
    for r in train:
        notices = first_notice[r["y"]]
        notices.setdefault(r["date"], np.inf)
        if r["context"] is None:
            notices[r["date"]] = min(notices[r["date"]], r["hour"])
    survivals = [{}, {}]
    for notices, survival in zip(first_notice, survivals):
        times = np.array(list(notices.values()))
        left = 1.0
        for h in HOURS:
            risk = np.count_nonzero(times >= h)
            events = np.count_nonzero(times == h)
            left *= 1 - (events + 0.5) / (risk + 5)
            survival[h] = left
    result = []
    for r, prior in zip(tests, priors):
        if r["horizon"]:
            result.append(prior)
            continue
        hour = r["hour"]
        groups = [
            [d for d in train if d["hour"] == hour and d["y"] == value]
            for value in (0, 1)
        ]
        if mode == "discrete-hazard":
            # No recognized announcement by this time is the survival event.
            # Fit separate first-notice survival for eventual open and closed days.
            likelihood = [s[hour] for s in survivals]
        else:
            signal = state(r)
            if mode == "smooth-bayes":
                groups = [
                    [d for d in train if abs(d["hour"] - hour) <= 3 and d["y"] == y]
                    for y in (0, 1)
                ]
            likelihood = [
                (1 + sum(state(d) == signal for d in g)) / (4 + len(g)) for g in groups
            ]
        result.append(expit(logit(prior) + np.log(likelihood[1] / likelihood[0])))
    return probabilities(result)


def model_factories():
    scaled = lambda model: make_pipeline(StandardScaler(), model)
    options = {
        "logit-ridge": lambda: scaled(LogisticRegression(C=0.08)),
        "logit-elastic": lambda: scaled(
            LogisticRegression(
                C=0.08, l1_ratio=0.5, solver="saga", max_iter=1500, random_state=11
            )
        ),
        "quadratic-logit": lambda: make_pipeline(
            PolynomialFeatures(2, include_bias=False),
            StandardScaler(),
            LogisticRegression(C=0.025),
        ),
        "gaussian-nb": lambda: GaussianNB(var_smoothing=0.04),
        "knn": lambda: scaled(KNeighborsClassifier(n_neighbors=21, weights="distance")),
        "rbf-svm": lambda: scaled(SVC(C=0.7, gamma="scale")),
        "random-forest": lambda: RandomForestClassifier(
            n_estimators=80, max_depth=4, min_samples_leaf=14, random_state=11
        ),
        "extra-trees": lambda: ExtraTreesClassifier(
            n_estimators=80, max_depth=5, min_samples_leaf=12, random_state=11
        ),
        "gradient-boost": lambda: GradientBoostingClassifier(
            n_estimators=70,
            max_depth=2,
            min_samples_leaf=12,
            learning_rate=0.045,
            random_state=11,
        ),
        "mlp": lambda: scaled(
            MLPClassifier(
                hidden_layer_sizes=(16,),
                alpha=0.3,
                solver="lbfgs",
                max_iter=1000,
                tol=0.001,
                random_state=11,
            )
        ),
    }
    return options


def native_factories():
    from catboost import CatBoostClassifier
    from lightgbm import LGBMClassifier
    from xgboost import XGBClassifier

    return {
        "catboost": lambda: CatBoostClassifier(
            iterations=80,
            depth=3,
            learning_rate=0.05,
            verbose=False,
            thread_count=1,
            allow_writing_files=False,
            random_seed=11,
        ),
        "lightgbm": lambda: LGBMClassifier(
            n_estimators=80,
            num_leaves=7,
            min_child_samples=15,
            learning_rate=0.045,
            verbosity=-1,
            n_jobs=1,
            random_state=11,
        ),
        "xgboost": lambda: XGBClassifier(
            n_estimators=85,
            max_depth=3,
            min_child_weight=4,
            learning_rate=0.045,
            reg_lambda=3,
            n_jobs=1,
            random_state=11,
        ),
    }


def fit_models(rows, labeled, x, y, masks, factories, frozen_reference):
    fit, test, all_fit = masks
    train_x, train_y, test_x = x[fit], y[fit], x[test]
    tests = [row for row, selected in zip(labeled, test) if selected]
    rolling, weekday, hmm = test_x[:, 4], test_x[:, -2], test_x[:, -1]
    pooled = (train_y.sum() + 1) / (len(train_y) + 2)
    predictions = {
        "current-v2": np.array(
            [r["current"] if r["current"] is not None else 0.5 for r in tests]
        ),
        "legacy-v1": np.array(
            [r["baseline"] if r["baseline"] is not None else 0.5 for r in tests]
        ),
        "pooled": np.full(len(tests), pooled),
        "rolling-beta": rolling,
        "ewma": test_x[:, -6],
        "weekday-eb": weekday,
        "two-state-hmm": hmm,
        "discrete-hazard": evidence_model(
            rows, all_fit, tests, weekday, "discrete-hazard"
        ),
        "event-bayes": evidence_model(rows, all_fit, tests, rolling, "event-bayes"),
        "hmm-event-bayes": evidence_model(rows, all_fit, tests, hmm, "smooth-bayes"),
    }
    if not frozen_reference:
        predictions["current-v2"] = np.where(
            [r["horizon"] == 0 for r in tests],
            predictions["event-bayes"],
            predictions["legacy-v1"],
        )
    for name, factory in factories.items():
        fitted = factory().fit(train_x, train_y)
        if name == "rbf-svm":
            estimate = expit(fitted.decision_function(test_x))
        elif name == "lightgbm":
            estimate = fitted.booster_.predict(test_x)
        else:
            estimate = fitted.predict_proba(test_x)[:, 1]
        predictions[name] = probabilities(estimate)
    return predictions


def merge_ensembles(pred, prior_p, prior_y):
    components = [
        name for name in pred if name not in ("current-v2", "legacy-v1", "pooled")
    ]
    matrix = np.column_stack([pred[name] for name in components])
    candidates = {**pred, "mean-ensemble": matrix.mean(axis=1)}
    families = (
        "event-bayes",
        "hmm-event-bayes",
        "logit-ridge",
        "extra-trees",
        "gradient-boost",
    )
    candidates["mixed-ensemble"] = np.column_stack(
        [pred[name] for name in families]
    ).mean(axis=1)
    if not len(prior_y):
        return {
            **candidates,
            "prior-best": pred["event-bayes"],
            "prior-top3": pred["event-bayes"],
            "stacking": candidates["mixed-ensemble"],
        }
    training = np.column_stack([prior_p[name] for name in components])
    errors = np.mean((training - prior_y[:, None]) ** 2, axis=0)
    ranking = np.argsort(errors, kind="stable")
    candidates["prior-best"] = matrix[:, ranking[0]]
    candidates["prior-top3"] = matrix[:, ranking[:3]].mean(axis=1)
    # Ridge toward equal weights, with a convex combination of earlier blind predictions.
    uniform = np.full(len(components), 1 / len(components))
    fit = minimize(
        lambda w: np.mean((training @ w - prior_y) ** 2)
        + 0.015 * np.sum((w - uniform) ** 2),
        uniform,
        bounds=[(0, 1)] * len(components),
        constraints={"type": "eq", "fun": lambda w: np.sum(w) - 1},
        method="SLSQP",
    )
    candidates["stacking"] = matrix @ (fit.x if fit.success else uniform)
    return candidates


def joint_opening(rows, all_fit, scored):
    """Fit a hurdle model for a dated opening-time proxy within an operating day."""
    outcomes = {}
    for row, include in zip(rows, all_fit):
        if include and row["y"] and row["openingLabel"] is not None:
            outcomes[ordinal(row["date"])] = row["openingLabel"]
    if not outcomes:
        return []
    seen_today = [
        r
        for r, use in zip(rows, all_fit)
        if use and not r["horizon"] and r["y"] and r["openingLabel"] is not None
    ]
    result = []
    for row in scored:
        if row["horizon"] or (row["y"] and row["openingLabel"] is None):
            continue
        target = ordinal(row["date"])
        for deadline in (18, 21, 24, 27):
            if deadline <= row["hour"]:
                continue
            stops = deadline * 60
            weighed = [
                (2 ** (-(target - old_day) / 42), actual <= stops)
                for old_day, actual in outcomes.items()
            ]
            cdf = (1 + sum(w * y for w, y in weighed)) / (
                2 + sum(w for w, _ in weighed)
            )
            matched = [
                (
                    2 ** (-(target - ordinal(other["date"])) / 42),
                    other["openingLabel"] <= stops,
                )
                for other in seen_today
                if other["hour"] == row["hour"] and state(other) == state(row)
            ]
            conditional = (5 * cdf + sum(w * y for w, y in matched)) / (
                5 + sum(w for w, _ in matched)
            )
            current = row["p"]["current-v2"]
            hmm = row["p"]["hmm-event-bayes"]
            result.append(
                {
                    "date": row["date"],
                    "deadline": deadline,
                    "y": int(row["y"] and row["openingLabel"] <= stops),
                    "p": {
                        "current-v2": current * cdf,
                        "current-gate-with-landmark": current * conditional,
                        "hmm-gate-with-landmark": hmm * conditional,
                    },
                }
            )
    return result


def folds(rows, args):
    labeled = [r for r in rows if r["context"] is not None]
    labeled_index = np.array([r["context"] is not None for r in rows])
    x = features(labeled, rows)
    y = np.array([r["y"] for r in labeled])
    origins = np.array([origin(r) for r in rows])
    targets = np.array([ordinal(r["date"]) for r in rows])
    seen_at = np.array(
        [r["observedAt"] if r["observedAt"] is not None else np.inf for r in rows]
    )
    catalog = model_factories()
    if args.native:
        catalog.update(native_factories())
    out = []
    joint = []
    prior = []
    for first, end in zip(args.boundaries, args.boundaries[1:]):
        a, b = ordinal(first), ordinal(end)
        all_fit = (origins < a) & (targets < a) & (seen_at <= a * DAY - 3 * 3_600_000)
        all_test = (origins >= a) & (origins < b) & (targets < b)
        fit, test = all_fit[labeled_index], all_test[labeled_index]
        if len(set(y[fit])) < 2 or not test.any():
            continue
        model_prediction = fit_models(
            rows,
            labeled,
            x,
            y,
            (fit, test, all_fit),
            catalog,
            frozen_reference=first >= max(args.evaluation_from, V2_READY_ON),
        )
        selected = [r for r, use in zip(labeled, test) if use]
        scored_chunk = []
        for horizon_group in (0, 1):
            indexes = np.array(
                [
                    i
                    for i, r in enumerate(selected)
                    if (r["horizon"] > 0) == horizon_group
                ]
            )
            if not indexes.size:
                continue
            current = {name: p[indexes] for name, p in model_prediction.items()}
            available = [
                record
                for record in prior
                if (record["horizon"] > 0) == horizon_group
                and record["observedAt"] is not None
                and record["observedAt"] <= a * DAY - 3 * 3_600_000
            ]
            prior_y = np.array([row["y"] for row in available])
            prior_p = {
                name: np.array([row["p"][name] for row in available])
                for name in current
            }
            predictions = merge_ensembles(current, prior_p, prior_y)
            for col, i in enumerate(indexes):
                result = {
                    **selected[i],
                    "fold": first,
                    "p": {
                        name: float(values[col]) for name, values in predictions.items()
                    },
                }
                out.append(result)
                prior.append(result)
                scored_chunk.append(result)
        if first >= args.evaluation_from:
            joint.extend(joint_opening(rows, all_fit, scored_chunk))
    return out, joint


def summarize(rows):
    if not rows:
        return {}
    y = np.array([row["y"] for row in rows])
    ref = np.array([row["p"]["current-v2"] for row in rows])
    groups = {
        d: np.array([i for i, row in enumerate(rows) if row["date"] == d])
        for d in sorted({row["date"] for row in rows})
    }
    rng = np.random.default_rng(190)
    picks = rng.integers(len(groups), size=(1500, len(groups)))
    out = {}
    for name in rows[0]["p"]:
        p = probabilities([row["p"][name] for row in rows])
        forecasts = np.array([row["p"][name] for row in rows])
        loss_delta = (forecasts - y) ** 2 - (ref - y) ** 2
        daily = np.array([loss_delta[indices].mean() for indices in groups.values()])
        ci = np.quantile(daily[picks].mean(axis=1), (0.025, 0.975))
        out[name] = {
            "brier": round(float(np.mean((forecasts - y) ** 2)), 5),
            "logLoss": round(
                float(-np.mean(y * np.log(p) + (1 - y) * np.log(1 - p))), 5
            ),
            "pairedDayDelta95": [round(float(n), 5) for n in ci],
        }
    return {"n": len(rows), "dates": len(groups), "open": int(y.sum()), "models": out}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("input")
    parser.add_argument("--from", dest="from_date", required=True)
    parser.add_argument("--to", dest="to_date", required=True)
    parser.add_argument("--labels")
    parser.add_argument("--exclude", action="append", default=[])
    parser.add_argument("--native", action="store_true")
    parser.add_argument("--boundaries", nargs="+", required=True)
    parser.add_argument("--evaluation-from", required=True)
    args = parser.parse_args()
    # Enforce chronological fold and holdout boundaries before accessing the replay.
    dates = [date.fromisoformat(d) for d in args.boundaries]
    if (
        len(dates) < 3
        or sorted(set(dates)) != dates
        or args.evaluation_from not in args.boundaries[:-1]
        or not (
            args.from_date < args.boundaries[0]
            and args.boundaries[-2] <= args.to_date < args.boundaries[-1]
        )
    ):
        parser.error(
            "Use distinct chronological boundaries and an evaluation boundary within the replay."
        )
    rows = replay(args)
    results, joint = folds(rows, args)
    today = lambda r: r["horizon"] == 0
    evaluation = [r for r in results if r["fold"] >= args.evaluation_from]
    evaluation_notices = [
        row
        for row in rows
        if row["context"] is None
        and row["current"] is not None
        and origin(row) >= ordinal(args.evaluation_from)
    ]
    output = {
        "reference": "Pre-evaluation v2-like scorer refit as-of. Post-boundary uses the frozen production model.",
        "folds": {
            split: summarize([r for r in results if r["fold"] == split])
            for split in args.boundaries[:-1]
        },
        "tune": summarize([r for r in results if r["fold"] < args.evaluation_from]),
        "evaluation": summarize(evaluation),
        "today": summarize([r for r in evaluation if today(r)]),
        "future": summarize([r for r in evaluation if not today(r)]),
        "todayAfter18": summarize(
            [r for r in evaluation if today(r) and r["hour"] >= 18]
        ),
        "todayConfirmedOnly": summarize(
            [r for r in evaluation if today(r) and r["source"] != "no-post"]
        ),
        "byOpeningDeadline": {
            str(deadline): summarize([r for r in joint if r["deadline"] == deadline])
            for deadline in (18, 21, 24, 27)
        },
        "afterAnnouncementReference": {
            "n": len(evaluation_notices),
            "brier": (
                round(
                    float(
                        np.mean(
                            [
                                (row["current"] - row["y"]) ** 2
                                for row in evaluation_notices
                            ]
                        )
                    ),
                    5,
                )
                if evaluation_notices
                else None
            ),
        },
    }
    print(json.dumps(output, ensure_ascii=False, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
