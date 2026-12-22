"""Offline quantile trees for the block replay. Inputs/outputs travel over pipes."""

import json
import sys

import numpy as np
from catboost import CatBoostRegressor
from lightgbm import LGBMRegressor
from sklearn.ensemble import GradientBoostingRegressor
from xgboost import XGBRegressor


def models():
    """Use shallow fixed models for the small number of independent sessions."""
    return {
        "sklearnQuantile": GradientBoostingRegressor(
            loss="quantile",
            alpha=0.5,
            n_estimators=48,
            max_depth=2,
            min_samples_leaf=40,
            learning_rate=0.06,
            random_state=7284,
        ),
        "lightgbmQuantile": LGBMRegressor(
            objective="quantile",
            alpha=0.5,
            n_estimators=48,
            num_leaves=7,
            min_child_samples=40,
            max_depth=3,
            learning_rate=0.05,
            verbosity=-1,
            n_jobs=1,
            random_state=7284,
        ),
        "catboostQuantile": CatBoostRegressor(
            loss_function="Quantile:alpha=0.5",
            iterations=48,
            depth=3,
            l2_leaf_reg=8,
            learning_rate=0.06,
            thread_count=1,
            allow_writing_files=False,
            verbose=False,
            random_seed=7284,
        ),
        "xgboostQuantile": XGBRegressor(
            objective="reg:quantileerror",
            quantile_alpha=0.5,
            n_estimators=48,
            max_depth=2,
            min_child_weight=20,
            learning_rate=0.06,
            reg_lambda=8,
            tree_method="hist",
            n_jobs=1,
            verbosity=0,
            random_state=7284,
        ),
    }


def replay(payload):
    groups = payload["groups"]
    warmup = payload["warmup"]
    train = [row for group in groups[:warmup] for row in group]
    replayed = []
    predictors = models()
    for i in range(warmup, payload["limit"]):
        today = groups[i]
        if not today:
            replayed.append({name: [] for name in predictors})
            continue
        x = np.asarray([row["x"] for row in train], dtype=np.float32)
        y = np.asarray([row["y"] for row in train], dtype=np.float32)
        current = np.asarray([row["x"] for row in today], dtype=np.float32)
        predictions = {}
        for name, model in predictors.items():
            model.fit(x, y)
            if name == "lightgbmQuantile":
                values = model.booster_.predict(current, num_threads=1)
            else:
                values = model.predict(current)
            predictions[name] = values.tolist()
        replayed.append(predictions)
        train.extend(today)
    return {"keys": list(predictors), "predictions": replayed}


if __name__ == "__main__":
    json.dump(replay(json.load(sys.stdin)), sys.stdout)
