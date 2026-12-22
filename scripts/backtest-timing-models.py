#!/usr/bin/env python3
"""Experimental opening and signup walk-forward comparison. Outputs aggregates only."""

import argparse
import json
from collections import defaultdict
from datetime import date
from pathlib import Path

import numpy as np
from scipy.special import ndtr, ndtri
from sklearn.ensemble import (
    ExtraTreesRegressor,
    GradientBoostingRegressor,
    RandomForestRegressor,
)
from sklearn.linear_model import HuberRegressor, LogisticRegression, Ridge
from sklearn.mixture import GaussianMixture
from sklearn.neighbors import KNeighborsRegressor
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

MINUTE = 60_000
DAY = 86_400_000
JST = 9 * 60 * MINUTE
EVENING = 17 * 60
FRACTIONS = np.array([0.1, 0.5, 0.9])
EPOCH = date(1970, 1, 1)
SEED = 37
FIELDS = ("start", "signup")
PRIMARY = ("fixed", "future")


def ordinal(value):
    return (date.fromisoformat(value) - EPOCH).days


def numeric(value, missing=-1):
    return missing if value is None else value


def distribution(values, weights=None):
    values = np.asarray(values, dtype=float)
    if not len(values):
        return None
    weights = np.ones(len(values)) if weights is None else np.asarray(weights)
    order = np.argsort(values)
    total = np.cumsum(weights[order])
    if total[-1] <= 0:
        return np.quantile(values, FRACTIONS)
    return values[order[np.searchsorted(total, total[-1] * FRACTIONS)]]


def interval_bounds(row, field):
    minimum = max(360, numeric(row["time"], 360))
    if field == "start":
        minimum = max(minimum, numeric(row["signup"], 360))
    upper = numeric(row["open"], 1799) if field == "signup" else 1799
    return minimum, max(minimum, upper)


def anchor(row, field):
    known = row["signup"] if field == "start" else row["open"]
    return (
        (known, 2 if field == "start" else 1) if known is not None else (row["prep"], 3)
    )


def normalize_forecast(points, row, field, baseline):
    if points is None or not np.isfinite(points).all():
        return baseline
    return np.sort(np.clip(points, *interval_bounds(row, field)))


def gaussian_quantiles(times, weights, low, high):
    average = np.average(times, weights=weights)
    sd = max(30, np.sqrt(np.average((times - average) ** 2, weights=weights)))
    floors = ndtr((low - average) / sd)
    width = ndtr((high - average) / sd) - floors
    return average + sd * ndtri(np.clip(floors + width * FRACTIONS, 1e-7, 1 - 1e-7))


def grid_quantiles(times, weights, low, high, scale, mode):
    if high <= low:
        return np.full(3, low)
    grid = np.arange(360, 1800, 15)
    distance = (grid[:, None] - times) / scale
    if mode == "kde":
        density = np.exp(-(distance**2) / 2) @ weights
    else:
        rounded = np.maximum(360, np.minimum(1785, 360 + ((times - 360) // 15) * 15))
        events = (grid[:, None] == rounded) @ weights
        risk = (grid[:, None] <= rounded) @ weights
        # Fractional events and risk pools shrink the sparse local hazard.
        width = max(1, scale // 15)
        pool = np.ones(2 * width + 1) / (2 * width + 1)
        events = np.convolve(events, pool, mode="same")
        risk = np.convolve(risk, pool, mode="same")
        hazard = np.minimum(0.98, (events + 0.01) / (risk + 0.5))
        survival = np.r_[1.0, np.cumprod(1 - hazard[:-1])]
        density = hazard * survival
    visible = (grid >= low) & (grid <= high)
    return distribution(grid[visible], density[visible])


def weights_for(days, row, half_life, weekday=1.0):
    return 2 ** ((days - row["originDay"]) / half_life) * np.where(
        (row["targetDay"] - days) % 7 == 0, weekday, 1.0
    )


def visible_history(row, outcomes, field):
    col = 1 if field == "start" else 2
    short = np.array(
        [
            [d, numeric(start), numeric(signup), numeric(prep)]
            for d, start, signup, prep in row["past"]
        ],
        dtype=float,
    ).reshape((-1, 4))
    earlier = np.array(
        [
            [d["day"], numeric(d["start"]), numeric(d["signup"]), -1]
            for d in outcomes
            if row["originDay"] - 420 <= d["day"] < row["originDay"]
            and d["observedAt"] is not None
            and d["observedAt"] <= row["at"]
        ],
        dtype=float,
    ).reshape((-1, 4))
    if len(short) and len(earlier):
        earlier = earlier[~np.isin(earlier[:, 0], short[:, 0])]
    full = np.concatenate((short, earlier))
    if row["afterMorning"]:
        short = short[short[:, 1] >= EVENING]
        full = full[full[:, 1] >= EVENING]
    return short[short[:, col] >= 0], full[full[:, col] >= 0]


def statistical(row, field, outcomes):
    short, long = visible_history(row, outcomes, field)
    col = 1 if field == "start" else 2
    value = row["baseline"][field]
    base = None if value is None else np.full(3, value, dtype=float)
    low, high = interval_bounds(row, field)
    models = {
        "v2": base,
        "v2_clock_floor": None if base is None else np.clip(base, low, high),
    }
    statistics = (
        "median_56",
        "ewma_weekday_56",
        "ewma_archive",
        "kernel_knn_archive",
        "conditional_kde",
        "discrete_hazard_30",
        "discrete_hazard_60",
        "kaplan_meier_conditional",
        "truncated_gaussian",
        "landmark_transition",
        "lognormal_landmark",
        "bayesian_session_mixture",
    )
    if not len(long):
        return {**models, **{name: base for name in statistics}}
    rows = short if len(short) else long
    models["median_56"] = distribution(rows[:, col])
    models["ewma_weekday_56"] = distribution(
        rows[:, col], weights_for(rows[:, 0], row, 21, 2)
    )
    times = long[:, col]
    weights = weights_for(long[:, 0], row, 70, 2)
    models["ewma_archive"] = distribution(times, weights)
    kernel = weights_for(long[:, 0], row, 42, 3)
    if row["afterMorning"]:
        kernel = kernel * np.where(times >= EVENING, 1, 0.05)
    width = np.minimum(
        (long[:, 0] - row["targetDay"]) % 365, (row["targetDay"] - long[:, 0]) % 365
    )
    kernel *= 0.6 + 0.4 / (1 + (width / 45) ** 2)
    models["kernel_knn_archive"] = distribution(times, kernel)
    models["conditional_kde"] = grid_quantiles(times, weights, low, high, 45, "kde")
    models["discrete_hazard_30"] = grid_quantiles(
        times, weights, low, high, 30, "hazard"
    )
    models["discrete_hazard_60"] = grid_quantiles(
        times, weights, low, high, 60, "hazard"
    )
    eligible = (times >= low) & (times <= high)
    models["kaplan_meier_conditional"] = distribution(
        times[eligible], weights[eligible]
    )
    models["truncated_gaussian"] = gaussian_quantiles(times, weights, low, high)
    # Two clock regimes with a weekday-shrunk session prior and a clock likelihood.
    phase = times >= EVENING
    same_weekday = (row["targetDay"] - long[:, 0]) % 7 == 0
    historical_night = (kernel[phase].sum() + 1) / (kernel.sum() + 2)
    p_night = (kernel[same_weekday & phase].sum() + 4 * historical_night) / (
        kernel[same_weekday].sum() + 4
    )
    mixture_weights = kernel.copy()
    for mask, mass in [(phase, p_night), (~phase, 1 - p_night)]:
        if mask.any():
            mixture_weights[mask] *= mass / mixture_weights[mask].sum()
    surviving = (times >= low) & (times <= high)
    models["bayesian_session_mixture"] = distribution(
        times[surviving], mixture_weights[surviving]
    )

    event, anchor_col = anchor(row, field)
    if event is None:
        models["landmark_transition"] = models["bayesian_session_mixture"]
        models["lognormal_landmark"] = models["conditional_kde"]
    else:
        direction = -1 if anchor_col == 1 else 1
        duration = direction * (times - long[:, anchor_col])
        valid = (long[:, anchor_col] >= 0) & (duration >= 0) & (duration <= 240)
        samples = event + direction * duration[valid]
        w = kernel[valid] / (1 + ((event - long[:, anchor_col][valid]) / 100) ** 2)
        alive = (samples >= low) & (samples <= high)
        models["landmark_transition"] = (
            distribution(samples[alive], w[alive]) if alive.sum() >= 2 else base
        )
        if valid.sum() >= 3:
            log_delays = np.log1p(duration[valid])
            med = np.average(log_delays, weights=w)
            sd = max(0.25, np.sqrt(np.average((log_delays - med) ** 2, weights=w)))
            models["lognormal_landmark"] = np.sort(
                event + direction * np.expm1(med + sd * ndtri(FRACTIONS))
            )
        else:
            models["lognormal_landmark"] = base
    return {
        name: normalize_forecast(points, row, field, base) if name != "v2" else points
        for name, points in models.items()
    }


def features(row, field):
    recent = sorted(row["past"], key=lambda x: -x[0])
    col = 1 if field == "start" else 2
    past = [
        (day, entry[col])
        for entry in recent
        if entry[col] is not None
        for day in [entry[0]]
    ]
    observed = np.array([observed for _, observed in past])
    same_day = [v for day, v in past if (row["targetDay"] - day) % 7 == 0]
    dow = 2 * np.pi * ((row["targetDay"] + 3) % 7) / 7
    season = 2 * np.pi * (row["targetDay"] - 18262) / 365.25
    event, _ = anchor(row, field)
    return [
        row["horizon"],
        np.sin(dow),
        np.cos(dow),
        np.sin(season),
        np.cos(season),
        numeric(row["time"]),
        numeric(row["prep"]),
        numeric(row["open"]),
        numeric(row["signup"]),
        row["afterMorning"],
        row["state"] == "unannounced",
        row["state"] == "prep",
        numeric(event),
        numeric(row["baseline"][field], 1200),
        len(observed),
        float(np.mean(observed >= EVENING)) if len(observed) else 0.5,
        np.median(observed) if len(observed) else 1200,
        np.median(same_day) if same_day else 1200,
        observed[0] if len(observed) else 1200,
        np.median(observed[:3]) if len(observed) else 1200,
        np.median(observed[:7]) if len(observed) else 1200,
        row["originDay"] - past[0][0] if past else 56,
    ]


def learners():
    return {
        "ridge": make_pipeline(StandardScaler(), Ridge(alpha=8)),
        "huber": make_pipeline(
            StandardScaler(), HuberRegressor(alpha=0.01, max_iter=300, epsilon=1.5)
        ),
        "supervised_knn": make_pipeline(
            StandardScaler(), KNeighborsRegressor(n_neighbors=12, weights="distance")
        ),
        "random_forest": RandomForestRegressor(
            n_estimators=48,
            min_samples_leaf=6,
            max_features=0.7,
            random_state=SEED,
            n_jobs=1,
        ),
        "extra_trees": ExtraTreesRegressor(
            n_estimators=48,
            min_samples_leaf=6,
            max_features=0.7,
            random_state=SEED,
            n_jobs=1,
        ),
        "sklearn_quantile_gb": GradientBoostingRegressor(
            loss="quantile",
            alpha=0.5,
            max_depth=2,
            n_estimators=60,
            min_samples_leaf=8,
            random_state=SEED,
        ),
    }


def boosted_models():
    import lightgbm as lgb
    import xgboost as xgb
    from catboost import CatBoostRegressor

    return {
        "lightgbm_mae": lgb.LGBMRegressor(
            objective="regression_l1",
            num_leaves=7,
            n_estimators=60,
            max_depth=3,
            min_child_samples=16,
            verbosity=-1,
            n_jobs=1,
            random_state=SEED,
        ),
        "xgboost_mae": xgb.XGBRegressor(
            objective="reg:absoluteerror",
            max_depth=2,
            n_estimators=60,
            learning_rate=0.08,
            n_jobs=1,
            random_state=SEED,
        ),
        "catboost_mae": CatBoostRegressor(
            loss_function="MAE",
            depth=3,
            iterations=65,
            learning_rate=0.1,
            verbose=False,
            allow_writing_files=False,
            thread_count=1,
            random_seed=SEED,
        ),
    }


def mixture_predictions(train_x, train_y, test_x, test, field):
    phase = train_y >= EVENING
    if min(phase.sum(), (~phase).sum()) < 5:
        return [None] * len(test)
    clf = make_pipeline(
        StandardScaler(), LogisticRegression(C=0.25, max_iter=250, random_state=SEED)
    )
    clf.fit(train_x, phase)
    probabilities = clf.predict_proba(test_x)[:, 1]
    forecasts = []
    for i, row in enumerate(test):
        low, high = interval_bounds(row, field)
        valid = (train_y >= low) & (train_y <= high)
        if not valid.any():
            forecasts.append(None)
            continue
        p = probabilities[i]
        weights = np.where(phase, p / phase.sum(), (1 - p) / (~phase).sum())
        forecasts.append(distribution(train_y[valid], weights[valid]))
    return forecasts


def gmm_predictions(train_y, test, field):
    if len(np.unique(train_y)) < 8:
        return [None] * len(test)
    model = GaussianMixture(2, reg_covar=900, random_state=SEED).fit(
        train_y.reshape(-1, 1)
    )
    grid = np.arange(360, 1800, 5)
    density = np.exp(model.score_samples(grid.reshape(-1, 1)))
    predictions = []
    for row in test:
        low, high = interval_bounds(row, field)
        valid = (grid >= low) & (grid <= high)
        predictions.append(distribution(grid[valid], density[valid]))
    return predictions


def hazard_grid(row, field):
    low, high = interval_bounds(row, field)
    return np.arange(30 * int(low // 30), 30 * int(high // 30) + 1, 30)


def hazard_features(row, field, bins):
    event, _ = anchor(row, field)
    shift = bins - numeric(event, 1100)
    reference = numeric(row["baseline"][field], 1200)
    common = np.tile(features(row, field), (len(bins), 1))
    slots = bins // 30
    clock = np.column_stack(
        (
            bins,
            (bins - 1100) ** 2,
            bins >= EVENING,
            bins >= 1440,
            shift,
            shift**2,
            (bins - reference) ** 2,
            shift * (event is not None),
            shift**2 * (event is not None),
            np.maximum(0, bins - 900),
            np.maximum(0, bins - 1200),
            np.maximum(0, bins - 1440),
            slots == reference // 30,
        )
    )
    return np.column_stack((common, clock))


def discrete_survival(training, testing, field, boosted):
    # One risk set per historical point-in-time snapshot. Incomplete outcomes
    # never generate rows implying that a service had not yet opened.
    day_counts = defaultdict(int)
    for row in training:
        day_counts[row["targetDay"]] += 1
    x = []
    y = []
    weights = []
    for row in training:
        event = row["labels"][field] // 30 * 30
        grid = hazard_grid(row, field)
        if not len(grid) or event < grid[0] or event > grid[-1]:
            continue
        risk = grid[grid <= event]
        x.append(hazard_features(row, field, risk))
        y.extend(risk == event)
        weights.extend([1 / day_counts[row["targetDay"]]] * len(risk))
    if not y or all(y):
        names = (
            ("covariate_logit_hazard", "lightgbm_hazard")
            if boosted
            else ("covariate_logit_hazard",)
        )
        return {name: [None] * len(testing) for name in names}
    model = make_pipeline(
        StandardScaler(), LogisticRegression(C=1.0, max_iter=300, random_state=SEED)
    )
    model.fit(np.concatenate(x), y, logisticregression__sample_weight=weights)
    models = {"covariate_logit_hazard": model.predict_proba}
    if boosted:
        from lightgbm import LGBMClassifier

        machine = LGBMClassifier(
            num_leaves=7,
            max_depth=3,
            n_estimators=45,
            min_child_samples=15,
            n_jobs=1,
            verbosity=-1,
            random_state=SEED,
        )
        machine.fit(np.concatenate(x), y, sample_weight=weights)
        models["lightgbm_hazard"] = lambda value: np.column_stack(
            (np.zeros(len(value)), machine.booster_.predict(value))
        )
    grids = [hazard_grid(row, field) for row in testing]
    offsets = np.cumsum([0, *map(len, grids)])
    test = np.concatenate(
        [hazard_features(row, field, grid) for row, grid in zip(testing, grids)]
    )
    predictions = {}
    for name, probability in models.items():
        risks = probability(test)[:, 1]
        forecasts = []
        for idx, grid in enumerate(grids):
            hazard = risks[offsets[idx] : offsets[idx + 1]]
            survival = np.r_[1.0, np.cumprod(1 - hazard)]
            density = hazard * survival[:-1]
            # Put the unresolved right-tail mass in the last possible bin.
            density[-1] += survival[-1]
            forecasts.append(distribution(grid + 15, density))
        predictions[name] = forecasts
    return predictions


def boosting_quantiles(x, y, test_x):
    from catboost import CatBoostRegressor
    from lightgbm import LGBMRegressor
    from xgboost import XGBRegressor

    light = []
    for quantile in FRACTIONS:
        model = LGBMRegressor(
            objective="quantile",
            alpha=quantile,
            max_depth=3,
            num_leaves=7,
            n_estimators=60,
            min_child_samples=16,
            verbosity=-1,
            n_jobs=1,
            random_state=SEED,
        )
        model.fit(x, y)
        light.append(model.booster_.predict(test_x))
    extreme = XGBRegressor(
        objective="reg:quantileerror",
        quantile_alpha=FRACTIONS,
        tree_method="hist",
        max_depth=2,
        n_estimators=60,
        learning_rate=0.08,
        n_jobs=1,
        random_state=SEED,
    ).fit(x, y)
    categorical = CatBoostRegressor(
        loss_function="MultiQuantile:alpha=0.1,0.5,0.9",
        depth=3,
        iterations=65,
        learning_rate=0.1,
        verbose=False,
        allow_writing_files=False,
        thread_count=1,
        random_seed=SEED,
    ).fit(x, y)
    return {
        "lightgbm_quantile": np.column_stack(light),
        "xgboost_quantile": extreme.predict(test_x),
        "catboost_quantile": categorical.predict(test_x),
    }


def aft_predictions(x, y, test_x, testing, field):
    import xgboost as xgb

    scale = 0.25
    data = xgb.DMatrix(x, nthread=1)
    data.set_float_info("label_lower_bound", y)
    data.set_float_info("label_upper_bound", y)
    model = xgb.train(
        {
            "objective": "survival:aft",
            "aft_loss_distribution": "normal",
            "aft_loss_distribution_scale": scale,
            "max_depth": 2,
            "base_score": float(np.median(y)),
            "eta": 0.1,
            "tree_method": "hist",
            "nthread": 1,
            "seed": SEED,
        },
        data,
        num_boost_round=60,
    )
    medians = model.predict(xgb.DMatrix(test_x, nthread=1))
    quantiles = []
    for row, median in zip(testing, medians):
        low, high = interval_bounds(row, field)
        center = np.log(median)
        lo = ndtr((np.log(low) - center) / scale)
        hi = ndtr((np.log(high) - center) / scale)
        quantiles.append(
            np.exp(
                center
                + scale * ndtri(np.clip(lo + (hi - lo) * FRACTIONS, 1e-7, 1 - 1e-7))
            )
        )
    return quantiles


def fit_models(training, test, field, native_boosters):
    x = np.array([features(row, field) for row in training])
    y = np.array([row["labels"][field] for row in training])
    test_x = np.array([features(row, field) for row in test])
    models = learners()
    if native_boosters:
        models.update(boosted_models())
    predictions = {}
    for name, predictor in models.items():
        predictor.fit(x, y)
        points = (
            predictor.booster_.predict(test_x)
            if name == "lightgbm_mae"
            else predictor.predict(test_x)
        )
        predictions[name] = [[p, p, p] for p in points]
    predictions["logistic_session_mixture"] = mixture_predictions(
        x, y, test_x, test, field
    )
    predictions["gaussian_mixture"] = gmm_predictions(y, test, field)
    predictions.update(discrete_survival(training, test, field, native_boosters))
    if native_boosters:
        predictions.update(boosting_quantiles(x, y, test_x))
        predictions["xgboost_aft"] = aft_predictions(x, y, test_x, test, field)
    return predictions


def groups(row):
    keys = [
        row["originType"],
        "today" if row["horizon"] == 0 else "ahead",
        f"horizon_{row['horizon']}",
        row["state"],
    ]
    if row["originType"] == "fixed":
        keys.append("fixed_18plus" if row["time"] >= 1080 else "fixed_early")
    if row["evidence"]["open"] == "operation":
        keys.append("operationCorroborated")
    return keys


def stacked_weight(history):
    if len(history) < 18:
        return 0.5
    weights = (0.0, 0.25, 0.5, 0.75, 1.0)

    def loss(weight):
        return np.mean(
            [
                abs(
                    (1 - weight) * r["models"]["v2"][1]
                    + weight * r["models"]["family_median"][1]
                    - r["actual"]
                )
                for r in history
            ]
        )

    return min(weights, key=loss)


def selector_group(row):
    if row["horizon"]:
        return "ahead"
    return "late" if row["time"] >= 1080 else "early"


def select_candidate(history):
    candidates = (
        "v2",
        "v2_clock_floor",
        "bayesian_session_mixture",
        "landmark_transition",
        "conditional_kde",
        "covariate_logit_hazard",
        "sklearn_quantile_gb",
        "family_median",
        "stage_ensemble",
    )
    if len({row["targetDay"] for row in history}) < 12:
        return "v2"

    def cost(name):
        values = [
            abs(row["models"][name][1] - row["actual"])
            for row in history
            if row["models"][name] is not None
        ]
        return np.mean(values) + 0.2 * np.quantile(values, 0.9) if values else np.inf

    return min(candidates, key=cost)


def walkforward(
    rows, outcomes, field, start_day, step, native_boosters, min_train_days
):
    rows = [r for r in rows if r["labels"][field] is not None]
    if not rows:
        return []
    scored = []
    for first in range(start_day, max(r["originDay"] for r in rows) + 1, step):
        freeze = first * DAY - JST + 6 * 60 * MINUTE
        training = [
            r
            for r in rows
            if r["originDay"] < first
            and r["observedAt"] is not None
            and r["observedAt"] <= freeze
            and r["targetDay"] < first
            and r["originType"] in PRIMARY
        ]
        testing = [r for r in rows if first <= r["originDay"] < first + step]
        training_days = len({r["targetDay"] for r in training})
        if not testing or training_days < min_train_days:
            continue
        offline = fit_models(training, testing, field, native_boosters)
        preceding = [
            r
            for r in scored
            if r["observedAt"] is not None
            and r["observedAt"] <= freeze
            and r["targetDay"] < first
            and r["originType"] in PRIMARY
            and r["models"]["v2"] is not None
        ]
        weights = {
            group: stacked_weight(
                [
                    r
                    for r in preceding
                    if ("today" if r["horizon"] == 0 else "ahead") == group
                ]
            )
            for group in ("today", "ahead")
        }
        selected = {
            group: select_candidate(
                [r for r in preceding if selector_group(r) == group]
            )
            for group in ("early", "late", "ahead")
        }
        for idx, row in enumerate(testing):
            models = statistical(row, field, outcomes)
            for name, values in offline.items():
                models[name] = normalize_forecast(values[idx], row, field, models["v2"])
            if models["v2"] is not None:
                members = [
                    models[name]
                    for name in (
                        "v2_clock_floor",
                        "kernel_knn_archive",
                        "discrete_hazard_30",
                        "logistic_session_mixture",
                        "sklearn_quantile_gb",
                    )
                ]
                if native_boosters:
                    members.append(models["catboost_mae"])
                models["family_median"] = np.median(
                    [m for m in members if m is not None], axis=0
                )
                models["v2_empirical_blend"] = (
                    models["v2_clock_floor"] + models["bayesian_session_mixture"]
                ) / 2
                models["stage_ensemble"] = (
                    (models["landmark_transition"] + models["v2_clock_floor"]) / 2
                    if anchor(row, field)[0] is not None
                    else models["v2_empirical_blend"]
                )
                weight = weights["today" if row["horizon"] == 0 else "ahead"]
                models["prequential_stack"] = (1 - weight) * models[
                    "v2"
                ] + weight * models["family_median"]
            else:
                for name in (
                    "family_median",
                    "v2_empirical_blend",
                    "stage_ensemble",
                    "prequential_stack",
                ):
                    models[name] = None
            chosen = selected[selector_group(row)]
            models["nested_selector"] = models[chosen]
            scored.append(
                {
                    **row,
                    "models": models,
                    "actual": row["labels"][field],
                    "fitDays": training_days,
                    "selected": chosen,
                }
            )
    return scored


def metric(rows, name):
    paired = [
        r
        for r in rows
        if r["models"]["v2"] is not None and r["models"][name] is not None
    ]
    if not paired:
        return None
    y = np.array([r["actual"] for r in paired])
    q = np.array([r["models"][name] for r in paired])
    base = np.array([r["models"]["v2"][1] for r in paired])
    error = abs(y - q[:, 1])
    residual = y[:, None] - q
    stats = {
        "n": len(paired),
        "days": len({r["targetDay"] for r in paired}),
        "mae": np.mean(error),
        "p90": np.quantile(error, 0.9, method="inverted_cdf"),
        "maeDelta": np.mean(error - abs(y - base)),
        "p90Delta": np.quantile(error, 0.9, method="inverted_cdf")
        - np.quantile(abs(y - base), 0.9, method="inverted_cdf"),
        "sessionMissPct": 100 * np.mean((y >= EVENING) != (q[:, 1] >= EVENING)),
        "geTenHour": np.sum(error >= 600),
    }
    if np.any(q[:, 2] > q[:, 0]):
        stats["interval80CoveragePct"] = 100 * np.mean((q[:, 0] <= y) & (y <= q[:, 2]))
        stats["interval80Width"] = np.mean(q[:, 2] - q[:, 0])
        stats["p90UpperCoveragePct"] = 100 * np.mean(y <= q[:, 2])
        stats["pinballMean"] = np.mean(
            np.maximum(FRACTIONS * residual, (FRACTIONS - 1) * residual)
        )
    result = {key: round(float(value), 3) for key, value in stats.items()}
    if name != "v2" and stats["days"] >= 12:
        counts = defaultdict(int)
        sums = defaultdict(float)
        for row, delta in zip(paired, error - abs(y - base)):
            counts[row["targetDay"]] += 1
            sums[row["targetDay"]] += delta
        draws = np.random.default_rng(SEED).integers(
            len(counts), size=(800, len(counts))
        )
        boot = np.array(list(sums.values()))[draws].sum(axis=1) / np.array(
            list(counts.values())
        )[draws].sum(axis=1)
        result["maeDeltaCI95"] = np.quantile(boot, [0.025, 0.975]).round(2).tolist()
    if name == "nested_selector":
        selected = defaultdict(int)
        for row in paired:
            selected[row["selected"]] += 1
        result["selections"] = selected
    return result


def review(scored, outer_day):
    partitions = defaultdict(list)
    for row in scored:
        phase = (
            "earlier"
            if row["originDay"] < outer_day and row["targetDay"] < outer_day
            else "outer" if row["originDay"] >= outer_day else None
        )
        if phase is None:
            continue
        if phase == "earlier" and (
            row["observedAt"] is None
            or row["observedAt"] > outer_day * DAY - JST + 6 * 60 * MINUTE
        ):
            continue
        for group in groups(row):
            partitions[phase, group].append(row)
    report = defaultdict(dict)
    for (phase, group), rows in partitions.items():
        report[phase][group] = {name: metric(rows, name) for name in rows[0]["models"]}
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("replay", type=Path)
    parser.add_argument("--first-fold", default="2025-05-01")
    parser.add_argument("--outer-cutoff", default="2026-10-01")
    parser.add_argument("--fold-days", type=int, default=28)
    parser.add_argument("--min-train-days", type=int, default=12)
    parser.add_argument("--field", choices=FIELDS, action="append")
    parser.add_argument("--native-boosters", action="store_true")
    args = parser.parse_args()
    if args.fold_days <= 0 or args.min_train_days < 5:
        parser.error(
            "--fold-days must be positive and --min-train-days must be at least 5"
        )
    data = json.loads(args.replay.read_text())
    output = {
        "firstFold": args.first_fold,
        "outerCutoff": args.outer_cutoff,
        "foldDays": args.fold_days,
        "minTrainDays": args.min_train_days,
        "archivePreviouslyUsed": True,
        "targets": {},
    }
    for field in args.field or FIELDS:
        result = walkforward(
            data["rows"],
            data["outcomes"],
            field,
            ordinal(args.first_fold),
            args.fold_days,
            args.native_boosters,
            args.min_train_days,
        )
        output["targets"][field] = review(result, ordinal(args.outer_cutoff))
    print(json.dumps(output, indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
