"""Compare offline machine-learning models on the menu replay folds."""

import argparse
from collections import Counter
import json
from pathlib import Path

from catboost import CatBoostClassifier
from lightgbm import LGBMClassifier
import numpy as np
from scipy.sparse import csr_matrix
from sklearn.ensemble import RandomForestClassifier
from sklearn.neural_network import MLPClassifier
from sklearn.preprocessing import normalize
from sklearn.svm import LinearSVC
from threadpoolctl import threadpool_limits
from xgboost import XGBClassifier

OPTIONS = {
    "randomForest": (2, 5),
    "lightGBM": (3, 7),
    "catBoost": (2, 4),
    "xgBoost": (2, 4),
    "linearSVM": (0.15, 1.0),
    "textSVM": (0.15, 1.0),
    "smallMLP": (8, 16),
}


def design(rows, use_text):
    columns = []
    values = []
    offsets = [0]
    for row in rows:
        columns.extend(i * 8 + v for i, v in enumerate(row["features"]))
        values.extend([1.0] * len(row["features"]))
        if use_text:
            columns.extend(56 + t - 16 for t in row["tokens"])
            values.extend([1.0] * len(row["tokens"]))
        offsets.append(len(columns))
    matrix = csr_matrix(
        (values, columns, offsets), shape=(len(rows), 568 if use_text else 56)
    )
    return normalize(matrix) if use_text else matrix.toarray()


def initialize(name, option):
    if name == "randomForest":
        return RandomForestClassifier(
            max_depth=option,
            min_samples_leaf=6,
            n_estimators=70,
            n_jobs=1,
            random_state=7,
        )
    if name == "lightGBM":
        return LGBMClassifier(
            num_leaves=option,
            n_estimators=55,
            min_child_samples=8,
            learning_rate=0.08,
            verbosity=-1,
            n_jobs=1,
            random_state=7,
        )
    if name == "catBoost":
        return CatBoostClassifier(
            depth=option,
            iterations=60,
            learning_rate=0.08,
            verbose=False,
            allow_writing_files=False,
            thread_count=1,
            random_seed=7,
        )
    if name == "xgBoost":
        return XGBClassifier(
            max_depth=option,
            n_estimators=55,
            learning_rate=0.08,
            min_child_weight=0.1,
            n_jobs=1,
            random_state=7,
        )
    if name == "smallMLP":
        return MLPClassifier(
            hidden_layer_sizes=(option,),
            max_iter=400,
            solver="adam",
            alpha=0.5,
            learning_rate_init=0.02,
            tol=0.001,
            random_state=7,
        )
    return LinearSVC(C=option, random_state=7)


def rank(name, option, training, evaluation):
    counts = Counter(row["date"] for row in training)
    categories = sorted(
        {category for row in training for category in row["categories"]}
    )
    if len(categories) < 2:
        return [categories] * len(evaluation)
    index = {category: i for i, category in enumerate(categories)}
    labels = []
    locations = []
    weights = []
    for i, row in enumerate(training):
        for category in row["categories"]:
            locations.append(i)
            labels.append(index[category])
            weights.append(1 / (len(row["categories"]) * counts[row["date"]]))
    use_text = name == "textSVM"
    model = initialize(name, option)
    model.fit(design(training, use_text)[locations], labels, sample_weight=weights)
    test = design(evaluation, use_text)
    if isinstance(model, LinearSVC):
        scores = model.decision_function(test)
        if scores.ndim == 1:
            scores = np.column_stack([-scores, scores])
    elif isinstance(model, LGBMClassifier):
        scores = model.booster_.predict(test)
        if scores.ndim == 1:
            scores = np.column_stack([1 - scores, scores])
    else:
        scores = model.predict_proba(test)
    return [
        [categories[i] for i in order]
        for order in np.argsort(-scores, axis=1, kind="stable")
    ]


def summary(predictions):
    n = len(predictions)
    hit = sum(bool(choices) and choices[0] in actual for actual, choices in predictions)
    hit3 = sum(
        bool(set(choices[:3]).intersection(actual)) for actual, choices in predictions
    )
    return {
        "n": n,
        "hits": hit,
        "top1": round(100 * hit / n, 2) if n else None,
        "top3": round(100 * hit3 / n, 2) if n else None,
    }


def compare(folds):
    overall = {name: [] for name in ("taxonomy", *OPTIONS)}
    common = {name: [] for name in overall}
    last_quarter = {name: [] for name in overall}
    before = {name: [] for name in overall}
    after = {name: [] for name in overall}
    results = []
    for fold in folds:
        test = fold["test"]
        if not test:
            continue
        predictions = {
            "taxonomy": [[row["taxonomy"]] if row["taxonomy"] else [] for row in test]
        }
        selections = {}
        for name, options in OPTIONS.items():
            validation = fold["validation"]
            # Each option is selected before obtaining the subsequent test predictions.
            results_by_option = []
            for option in options:
                ranks = rank(name, option, fold["training"], validation)
                hits = summary(zip_predictions(validation, ranks))["hits"]
                results_by_option.append((hits, option))
            _, chosen = max(results_by_option, key=lambda score: score[0])
            selections[name] = chosen
            predictions[name] = rank(name, chosen, fold["refit"], test)
        fold_result = {}
        for name, ranks in predictions.items():
            pairs = zip_predictions(test, ranks)
            fold_result[name] = summary(pairs)
            overall[name].extend(pairs)
            for row, pair in zip(test, pairs):
                if row["taxonomy"]:
                    common[name].append(pair)
                    if row["date"] >= "2026-10-01":
                        last_quarter[name].append(pair)
                if row["horizon"] == 0:
                    (after if row["known"] else before)[name].append(pair)
        results.append(
            {"month": fold["first"], "options": selections, "metrics": fold_result}
        )
    return {
        "folds": results,
        "all": {name: summary(rows) for name, rows in overall.items()},
        "common": {name: summary(rows) for name, rows in common.items()},
        "lastQuarterCommon": {
            name: summary(rows) for name, rows in last_quarter.items()
        },
        "before": {name: summary(rows) for name, rows in before.items()},
        "after": {name: summary(rows) for name, rows in after.items()},
    }


def zip_predictions(rows, ranks):
    return [(row["categories"], classes) for row, classes in zip(rows, ranks)]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("features", type=Path)
    args = parser.parse_args()
    with threadpool_limits(limits=1):
        print(
            json.dumps(
                compare(json.loads(args.features.read_text(encoding="utf8"))), indent=2
            )
        )
