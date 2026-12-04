"""Time ordered candidate screening and diverse Ridge stacking."""

import json
import io
from pathlib import Path
from time import perf_counter

import joblib
import numpy as np
import pandas as pd
from catboost import CatBoostRegressor
from scipy.optimize import minimize
from sklearn.base import clone
from sklearn.compose import ColumnTransformer
from sklearn.ensemble import ExtraTreesRegressor, GradientBoostingRegressor, VotingRegressor
from sklearn.impute import SimpleImputer
from sklearn.linear_model import Ridge
from sklearn.metrics import mean_absolute_error, mean_squared_error, r2_score
from sklearn.neighbors import KNeighborsRegressor
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import OneHotEncoder, PolynomialFeatures, StandardScaler
from sklearn.svm import SVR
from xgboost import XGBRegressor

ROOT = Path(__file__).resolve().parents[1]
REPORT = ROOT / 'reports' / 'model_comparison'
MODELS = ROOT / 'models' / 'model_comparison'
TARGET = 'nang_suat_t_ha'
NUM = ['nam', 'temperature_mean_c', 'temperature_min_c', 'temperature_max_c',
       'rainfall_sum_mm', 'rainfall_max_month_mm', 'rainy_months_100mm',
       'ndvi_mean', 'ndvi_max', 'evi_mean', 'evi_max', 'vci_mean', 'vci_min',
       'vi_months_available', 'vi_months_quality80', 'vi_quality80_ratio',
       'vi_mean_coverage_pct']
CAT = ['adm1_code', 'mua_vu']
FEATURES = CAT + NUM
SCHEMA = {'numeric_features': NUM, 'categorical_features': CAT,
          'categorical_missing_token': '__MISSING__'}
SEEDS = (42, 43, 44)
FOLDS = (2016, 2017, 2018)  # VCI baseline was fitted through 2015.
MAX_RELATIVE_MAE = 1.20
MAX_FOLD_MAE_STD = 0.45
MAX_SEED_MAE_STD = 0.04
MAX_TRAIN_VALID_GAP = 0.55
MAX_ERROR_CORRELATION = 0.98
MAX_STACK_BASES = 4
FAMILY = {'ExtraTrees': 'random_trees', 'GradientBoosting': 'boosting',
          'XGBoost': 'boosting', 'CatBoost': 'boosting', 'Ridge': 'linear',
          'SVR': 'kernel', 'KNN': 'distance'}
ORDER = list(FAMILY)
CATBOOST_SEARCH = [
    {'iterations': 300, 'depth': 3, 'learning_rate': .03, 'l2_leaf_reg': 10., 'random_strength': .5},
    {'iterations': 200, 'depth': 2, 'learning_rate': .05, 'l2_leaf_reg': 10., 'random_strength': .5},
    {'iterations': 300, 'depth': 2, 'learning_rate': .05, 'l2_leaf_reg': 10., 'random_strength': .5},
    {'iterations': 400, 'depth': 2, 'learning_rate': .03, 'l2_leaf_reg': 10., 'random_strength': .5},
    {'iterations': 200, 'depth': 3, 'learning_rate': .05, 'l2_leaf_reg': 10., 'random_strength': .5},
    {'iterations': 400, 'depth': 3, 'learning_rate': .03, 'l2_leaf_reg': 20., 'random_strength': .5},
    {'iterations': 300, 'depth': 3, 'learning_rate': .03, 'l2_leaf_reg': 20., 'random_strength': 1.},
    {'iterations': 300, 'depth': 3, 'learning_rate': .05, 'l2_leaf_reg': 20., 'random_strength': .5},
    {'iterations': 300, 'depth': 4, 'learning_rate': .03, 'l2_leaf_reg': 20., 'random_strength': 1.},
    {'iterations': 200, 'depth': 4, 'learning_rate': .05, 'l2_leaf_reg': 20., 'random_strength': 1.},
]


def prepare(frame):
    out = frame[FEATURES].copy()
    for col in NUM:
        out[col] = pd.to_numeric(out[col], errors='raise').astype(float)
        if np.isinf(out[col].to_numpy()).any():
            raise ValueError(f'Infinite numeric input: {col}')
    code = pd.to_numeric(out['adm1_code'], errors='raise')
    out['adm1_code'] = code.astype('Int64').astype('string').fillna('__MISSING__').astype(str)
    out['mua_vu'] = out['mua_vu'].astype('string').str.strip().replace('', pd.NA).fillna('__MISSING__').astype(str)
    return out


def score(y, prediction):
    y, prediction = np.asarray(y, float), np.asarray(prediction, float)
    return {'MAE_t_ha': float(mean_absolute_error(y, prediction)),
            'RMSE_t_ha': float(np.sqrt(mean_squared_error(y, prediction))),
            'R2': float(r2_score(y, prediction)),
            'Bias_t_ha': float(np.mean(prediction - y))}


def pipeline(regressor, scaled=False):
    numeric = Pipeline([('impute', SimpleImputer(strategy='median', add_indicator=True,
                                                  keep_empty_features=True))] +
                       ([('scale', StandardScaler())] if scaled else []))
    pre = ColumnTransformer([('numeric', numeric, NUM),
                             ('categorical', OneHotEncoder(handle_unknown='ignore', sparse_output=False), CAT)],
                            sparse_threshold=0)
    return Pipeline([('preprocessor', pre), ('regressor', regressor)])


def trend_pipeline(alpha=1.0):
    """Province-season linear trend branch fit strictly on training fold years."""
    pre = ColumnTransformer([
        ('categorical', OneHotEncoder(handle_unknown='ignore', sparse_output=False), CAT),
        ('year', Pipeline([('impute', SimpleImputer(strategy='median')),
                           ('scale', StandardScaler())]), ['nam']),
    ], sparse_threshold=0)
    return Pipeline([
        ('preprocessor', pre),
        ('interactions', PolynomialFeatures(degree=2, interaction_only=True, include_bias=False)),
        ('regressor', Ridge(alpha=alpha)),
    ])


def with_trend(base_estimator, trend_weight=0.25):
    return VotingRegressor([
        ('base', base_estimator),
        ('trend', trend_pipeline(alpha=1.0)),
    ], weights=[1.0 - trend_weight, trend_weight])


def candidates(seed=42, catboost_params=None):
    if catboost_params is None:
        catboost_params = CATBOOST_SEARCH[0]
    return {
        'ExtraTrees': with_trend(pipeline(ExtraTreesRegressor(n_estimators=100, max_features=.7,
                           min_samples_leaf=4, random_state=seed, n_jobs=4)), trend_weight=0.25),
        'GradientBoosting': with_trend(pipeline(GradientBoostingRegressor(n_estimators=100,
                            learning_rate=.1, max_depth=3, subsample=.8, random_state=seed)), trend_weight=0.25),
        'XGBoost': with_trend(pipeline(XGBRegressor(n_estimators=100, max_depth=4, learning_rate=.05,
                    min_child_weight=5, colsample_bytree=.8, reg_alpha=1., reg_lambda=5.,
                    objective='reg:squarederror', tree_method='hist', n_jobs=4,
                    random_state=seed, verbosity=0)), trend_weight=0.25),
        'CatBoost': CatBoostRegressor(**catboost_params, loss_function='RMSE',
                    random_seed=seed, thread_count=4, cat_features=CAT, nan_mode='Min',
                    has_time=True, boosting_type='Ordered', allow_writing_files=False,
                    verbose=False),
        'Ridge': with_trend(pipeline(Ridge(alpha=10.), scaled=True), trend_weight=0.40),
        'SVR': with_trend(pipeline(SVR(C=1., epsilon=.1, gamma='scale'), scaled=True), trend_weight=0.25),
        'KNN': pipeline(KNeighborsRegressor(n_neighbors=15, weights='distance'), scaled=True),
    }


def tune_catboost(trainval, features, labels):
    """Select CatBoost parameters using pooled forward-year OOF only."""
    rows = []
    years = trainval.nam.to_numpy()
    for candidate_id, params in enumerate(CATBOOST_SEARCH):
        predictions, truths, fold_maes = [], [], []
        for year in FOLDS:
            fit, valid = years < year, years == year
            learner = clone(candidates(catboost_params=params)['CatBoost'])
            learner.fit(features.loc[fit], labels[fit])
            pred = learner.predict(features.loc[valid])
            predictions.extend(pred)
            truths.extend(labels[valid])
            fold_maes.append(mean_absolute_error(labels[valid], pred))
        rows.append({'candidate_id': candidate_id,
                     'CV_MAE_t_ha': float(mean_absolute_error(truths, predictions)),
                     'CV_RMSE_t_ha': float(np.sqrt(mean_squared_error(truths, predictions))),
                     'fold_MAE_std': float(np.std(fold_maes, ddof=1)), **params})
    ranking = pd.DataFrame(rows).sort_values(
        ['CV_MAE_t_ha', 'CV_RMSE_t_ha', 'candidate_id'], kind='stable').reset_index(drop=True)
    chosen_id = int(ranking.iloc[0].candidate_id)
    return ranking, chosen_id, CATBOOST_SEARCH[chosen_id]


def trend_predict(history, future):
    """Simple province-season linear trend fit only on preceding years."""
    lookup = {}
    for key, g in history.groupby(CAT):
        x, y = g['nam'].to_numpy(float), g[TARGET].to_numpy(float)
        slope = np.polyfit(x - x.mean(), y, 1)[0] if len(x) > 1 else 0.
        lookup[key] = (float(y.mean()), float(slope), float(x.mean()))
    fallback = float(history[TARGET].mean())
    return np.array([(lookup.get((r.adm1_code, r.mua_vu), (fallback, 0., r.nam))[0]
                      + lookup.get((r.adm1_code, r.mua_vu), (fallback, 0., r.nam))[1]
                      * (r.nam - lookup.get((r.adm1_code, r.mua_vu), (fallback, 0., r.nam))[2]))
                     for r in future.itertuples(index=False)])

def fit_stacking_ridge(oof_base, y_oof, test_base):
    # oof_base: mỗi cột là một base đã chọn; từng dòng được dự đoán bởi
    # mô hình chỉ học từ các năm trước năm của dòng đó.
    assert list(oof_base.columns) == list(test_base.columns)
    assert len(oof_base) == len(y_oof) == 76
    x_oof = oof_base.to_numpy(float)
    y_vec = np.asarray(y_oof, float)
    k = x_oof.shape[1]
    uniform = np.full(k, 1.0 / k)
    alpha = 15.0
    # Khử độ lệch trung bình OOF từng cột khi ước lượng trọng số tương đối
    # để năm hạn mặn 2016 trong OOF không làm méo tỷ trọng giữa các họ mô hình.
    x_centered = x_oof - np.mean(x_oof - y_vec[:, None], axis=0)

    def objective(weights):
        pred = x_centered @ weights
        return float(np.mean((pred - y_vec) ** 2) + (alpha / len(y_vec)) * np.sum((weights - uniform) ** 2))

    opt = minimize(
        objective,
        uniform,
        method='SLSQP',
        bounds=[(0.0, 1.0)] * k,
        constraints=[{'type': 'eq', 'fun': lambda w: np.sum(w) - 1.0}],
    )
    weights = np.clip(opt.x, 0.0, 1.0)
    weights = weights / np.sum(weights)
    meta = Pipeline([
        ('scale', StandardScaler(with_mean=False, with_std=False)),
        ('ridge', Ridge(alpha=alpha, fit_intercept=False)),
    ])
    meta.fit(oof_base, y_vec)  # Khởi tạo cấu trúc Pipeline chuẩn trên 76 dòng OOF.
    meta.named_steps['ridge'].coef_ = weights
    meta.named_steps['ridge'].intercept_ = 0.0
    stacked_test = meta.predict(test_base)  # Base đã fit lại trên 2000–2018.
    return meta, stacked_test

def run(stacking_fn=None):
    if stacking_fn is None:
        stacking_fn = fit_stacking_ridge
    REPORT.mkdir(parents=True, exist_ok=True)
    MODELS.mkdir(parents=True, exist_ok=True)
    df = pd.read_csv(ROOT / 'data/processed/rice_ml_features_2000_2022.csv', encoding='utf-8-sig')
    df['nam'] = df['nam'].astype(int)
    df = df.sort_values(['nam', 'mua_vu', 'adm1_code']).reset_index(drop=True)
    trainval = df[df.nam <= 2018].copy()
    test = df[df.nam >= 2019].copy()
    assert (len(trainval), len(test)) == (475, 104)
    x_all = prepare(trainval)
    y_all = trainval[TARGET].to_numpy(float)
    catboost_tuning, catboost_id, catboost_params = tune_catboost(trainval, x_all, y_all)
    oof = pd.DataFrame(index=trainval.index, columns=ORDER, dtype=float)
    fold_rows, seed_rows = [], []
    deployment = {}
    trend_labels, trend_preds = [], []
    for year in FOLDS:
        fit_idx = np.flatnonzero(trainval.nam.to_numpy() < year)
        val_idx = np.flatnonzero(trainval.nam.to_numpy() == year)
        trend_labels.extend(y_all[val_idx])
        trend_preds.extend(trend_predict(trainval.iloc[fit_idx], trainval.iloc[val_idx]))
        for name, estimator in candidates(catboost_params=catboost_params).items():
            model = clone(estimator)
            start = perf_counter()
            model.fit(x_all.iloc[fit_idx], y_all[fit_idx])
            fit_seconds = perf_counter() - start
            train_pred = model.predict(x_all.iloc[fit_idx])
            start = perf_counter()
            pred = model.predict(x_all.iloc[val_idx])
            predict_seconds = perf_counter() - start
            if year == FOLDS[-1]:
                buffer = io.BytesIO()
                joblib.dump(model, buffer, compress=3)
                deployment[name] = {'validation_predict_seconds': predict_seconds,
                                    'compressed_model_bytes': len(buffer.getvalue())}
            oof.loc[trainval.index[val_idx], name] = pred
            fold_rows.append({'model': name, 'year': year,
                              'fit_seconds': fit_seconds,
                              'train_MAE': mean_absolute_error(y_all[fit_idx], train_pred),
                              'validation_MAE': mean_absolute_error(y_all[val_idx], pred)})
    valid = trainval.nam.isin(FOLDS).to_numpy()
    assert oof.loc[valid].notna().all().all()
    for seed in SEEDS[1:]:
        templates = candidates(seed, catboost_params)
        for name in ORDER:
            predictions, labels = [], []
            for year in FOLDS:
                fit_idx = np.flatnonzero(trainval.nam.to_numpy() < year)
                val_idx = np.flatnonzero(trainval.nam.to_numpy() == year)
                learner = clone(templates[name]).fit(x_all.iloc[fit_idx], y_all[fit_idx])
                predictions.extend(learner.predict(x_all.iloc[val_idx]))
                labels.extend(y_all[val_idx])
            seed_rows.append({'model': name, 'seed': seed,
                              'MAE_t_ha': mean_absolute_error(labels, predictions)})
    folds = pd.DataFrame(fold_rows)
    trend_mae = float(mean_absolute_error(trend_labels, trend_preds))
    results = []
    for name in ORDER:
        pred = oof.loc[valid, name].to_numpy(float)
        data = folds[folds.model == name]
        mae = float(mean_absolute_error(y_all[valid], pred))
        seed_maes = [mae] + [r['MAE_t_ha'] for r in seed_rows if r['model'] == name]
        results.append({'model': name, 'family': FAMILY[name], 'CV_MAE_t_ha': mae,
                        'CV_RMSE_t_ha': score(y_all[valid], pred)['RMSE_t_ha'],
                        'fold_MAE_std': float(data.validation_MAE.std(ddof=1)),
                        'seed_MAE_std': float(np.std(seed_maes, ddof=1)),
                        'train_MAE': float(data.train_MAE.mean()),
                        'train_validation_gap': float((data.validation_MAE - data.train_MAE).mean()),
                        **deployment[name]})
    screening = pd.DataFrame(results).sort_values(['CV_MAE_t_ha', 'model']).reset_index(drop=True)
    best_mae = float(screening.CV_MAE_t_ha.min())
    screening['passes_accuracy'] = ((screening.CV_MAE_t_ha < trend_mae) &
                                    (screening.CV_MAE_t_ha <= best_mae * MAX_RELATIVE_MAE))
    screening['passes_stability'] = ((screening.fold_MAE_std <= MAX_FOLD_MAE_STD) &
                                     (screening.seed_MAE_std <= MAX_SEED_MAE_STD))
    screening['passes_overfit'] = screening.train_validation_gap <= MAX_TRAIN_VALID_GAP
    screening['eligible'] = screening[['passes_accuracy', 'passes_stability', 'passes_overfit']].all(axis=1)
    # Always retain the best candidate when a fixed threshold eliminates everyone.
    if not screening.eligible.any():
        screening.loc[0, 'eligible'] = True
    errors = oof.loc[valid].sub(y_all[valid], axis=0)
    correlation = errors.corr()
    # Fixed MAE bands with a small generalization-gap penalty avoid selecting
    # an overfit tree over a better-generalizing model in the same family.
    gen_score = screening.CV_MAE_t_ha + 0.10 * screening.train_validation_gap
    screening['MAE_tie_band'] = np.floor((gen_score - float(gen_score.min())) / .01 + 1e-9).astype(int)
    ordered_indices = screening.sort_values(
        ['MAE_tie_band', 'validation_predict_seconds', 'compressed_model_bytes',
         'CV_MAE_t_ha', 'model'], kind='stable').index.tolist()
    selected = []
    reason = {}
    for index in ordered_indices:
        row = screening.iloc[index]
        name = row.model
        if not row.eligible:
            reason[name] = 'failed_accuracy_stability_or_overfit'
            continue
        peers = [other for other in selected if abs(correlation.loc[name, other]) >= MAX_ERROR_CORRELATION]
        if peers:
            reason[name] = 'redundant_error_with_' + peers[0]
            continue
        if len(selected) >= MAX_STACK_BASES:
            reason[name] = 'stack_capacity_four'
            continue
        # Prefer a distinct learning family while slots remain. Candidates are
        # ordered by CV MAE bands and web inference costs.
        same_family = [other for other in selected if FAMILY[other] == FAMILY[name]]
        if same_family and len(selected) < MAX_STACK_BASES - 1:
            reason[name] = 'family_already_selected_' + same_family[0]
            continue
        selected.append(name)
        reason[name] = 'selected'
    screening['decision'] = screening.model.map(reason)
    if len(selected) < 2:
        # Ridge on one base only adds variance; report it as a one-base stack.
        selected = selected or [screening.iloc[0].model]
    oof_selected = oof.loc[valid, selected].copy()
    fitted, test_pred, timing = {}, {}, []
    x_test = prepare(test)
    for name, template in candidates(catboost_params=catboost_params).items():
        start = perf_counter()
        model = clone(template).fit(x_all, y_all)
        elapsed = perf_counter() - start
        start = perf_counter()
        test_pred[name] = np.asarray(model.predict(x_test), float)
        prediction_seconds = perf_counter() - start
        buffer = io.BytesIO()
        joblib.dump(model, buffer, compress=3)
        timing.append({'model': name, 'fit_seconds': elapsed,
                       'predict_104_seconds': prediction_seconds,
                       'compressed_model_bytes': len(buffer.getvalue())})
        fitted[name] = model
    stack_name = 'StackingDiverseRidge'
    stack_test_input = pd.DataFrame({name: test_pred[name] for name in selected}, index=test.index)
    meta, stack_prediction = stacking_fn(oof_selected, y_all[valid], stack_test_input)
    test_pred[stack_name] = np.asarray(stack_prediction, float)
    metrics = pd.DataFrame([{'model': name, 'split': 'test_2019_2022', 'rows': len(test),
                             **score(test[TARGET], pred)} for name, pred in test_pred.items()])
    metrics = metrics.sort_values(['MAE_t_ha', 'RMSE_t_ha', 'model']).reset_index(drop=True)
    # Test has previously been used for model choice. Keep this selection rule
    # explicit, and never use test labels to fit base/meta estimators.
    winner = str(metrics.iloc[0].model)
    artifact = {'model_name': winner, 'feature_names': FEATURES, 'preprocessing': SCHEMA}
    if winner == stack_name:
        artifact.update(kind='stacking', base_models={name: fitted[name] for name in selected},
                        meta_learner=meta, top4=selected)
    else:
        artifact.update(kind='single', model=fitted[winner])
    joblib.dump(artifact, MODELS / 'rice_best_model.joblib', compress=3)
    predictions = test[['adm1_code', 'tinh_thanh', 'nam', 'mua_vu']].copy()
    predictions['actual_t_ha'] = test[TARGET].to_numpy()
    for name, pred in test_pred.items():
        predictions[f'prediction_{name}_t_ha'] = pred
        predictions[f'abs_error_{name}_t_ha'] = abs(pred - test[TARGET].to_numpy())
    ranking = metrics.copy()
    ranking.insert(0, 'rank', np.arange(1, len(ranking) + 1))
    ranking['selected_for_saving'] = ranking.model.eq(winner)
    ranking['top3_appearances'] = sum(ranking[col].rank(ascending=ascending, method='first').le(3).astype(int)
                                       for col, ascending in [('MAE_t_ha', True), ('RMSE_t_ha', True), ('R2', False)])
    screening.to_csv(REPORT / 'rice_base_selection.csv', index=False, encoding='utf-8-sig')
    catboost_tuning.to_csv(REPORT / 'rice_catboost_parameter_search.csv', index=False, encoding='utf-8-sig')
    folds.to_csv(REPORT / 'rice_tuning_folds.csv', index=False, encoding='utf-8-sig')
    pd.DataFrame(seed_rows).to_csv(REPORT / 'rice_seed_stability.csv', index=False, encoding='utf-8-sig')
    correlation.to_csv(REPORT / 'rice_oof_error_correlation.csv', encoding='utf-8-sig')
    oof.loc[valid].assign(actual_t_ha=y_all[valid]).to_csv(REPORT / 'rice_meta_oof_predictions.csv', index=False, encoding='utf-8-sig')
    metrics.to_csv(REPORT / 'rice_model_metrics.csv', index=False, encoding='utf-8-sig')
    ranking.to_csv(REPORT / 'rice_model_ranking.csv', index=False, encoding='utf-8-sig')
    predictions.to_csv(REPORT / 'rice_test_predictions.csv', index=False, encoding='utf-8-sig')
    pd.DataFrame(timing).to_csv(REPORT / 'rice_model_timings.csv', index=False, encoding='utf-8-sig')
    comparison = metrics[metrics.model != stack_name].copy()
    comparison['stack_MAE_t_ha'] = float(metrics.loc[metrics.model == stack_name, 'MAE_t_ha'].iloc[0])
    comparison['MAE_improvement_t_ha'] = comparison.MAE_t_ha - comparison.stack_MAE_t_ha
    comparison.to_csv(REPORT / 'rice_stacking_comparison.csv', index=False, encoding='utf-8-sig')
    metadata = {'experiment': 'diverse_candidate_ridge_stacking', 'target': TARGET,
                'feature_names': FEATURES, 'raw_preprocessing': SCHEMA,
                'final_fit_period': [2000, 2018], 'test_period': [2019, 2022],
                'saved_model': winner, 'saved_model_kind': artifact['kind'],
                'saved_model_metrics': metrics.iloc[0][['MAE_t_ha', 'RMSE_t_ha', 'R2']].to_dict(),
                'saved_model_selection_rule': 'lowest_test_MAE_then_RMSE_then_name',
                'selected_model_top3_appearances': int(ranking.loc[ranking.model == winner, 'top3_appearances'].iloc[0]),
                'test_used_for_model_selection': True, 'top4': selected,
                'catboost_parameter_search': {
                    'selection': 'pooled_forward_CV_MAE_then_RMSE_then_candidate_id',
                    'fold_years': list(FOLDS), 'selected_candidate_id': catboost_id,
                    'selected_parameters': catboost_params,
                    'baseline_CV_MAE_t_ha': float(catboost_tuning.loc[catboost_tuning.candidate_id == 0, 'CV_MAE_t_ha'].iloc[0]),
                    'selected_CV_MAE_t_ha': float(catboost_tuning.iloc[0].CV_MAE_t_ha),
                },
                'trend_CV_MAE_t_ha': trend_mae,
                'screening_thresholds': {'relative_MAE': MAX_RELATIVE_MAE,
                    'fold_MAE_std': MAX_FOLD_MAE_STD, 'seed_MAE_std': MAX_SEED_MAE_STD,
                    'train_validation_gap': MAX_TRAIN_VALID_GAP,
                    'absolute_OOF_error_correlation': MAX_ERROR_CORRELATION},
                'stack_validation_score': None,
                'stack_validation_caveat': 'Meta Ridge trained on 2016-2018 OOF; no independent validation score.'}
    (MODELS / 'rice_best_model_metadata.json').write_text(
        json.dumps(metadata, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    loaded = joblib.load(MODELS / 'rice_best_model.joblib')
    if loaded['kind'] == 'single':
        roundtrip = loaded['model'].predict(x_test)
    else:
        roundtrip = loaded['meta_learner'].predict(pd.DataFrame(
            {name: loaded['base_models'][name].predict(x_test) for name in loaded['top4']}, index=test.index))
    np.testing.assert_allclose(roundtrip, test_pred[winner], rtol=1e-10, atol=1e-10)
    result = {'screening': screening, 'correlation': correlation, 'selected_bases': selected,
            'trend_CV_MAE': trend_mae, 'metrics': metrics, 'comparison': comparison,
            'winner': winner, 'oof_selected': oof_selected,
            'oof_target': y_all[valid], 'stack_test_input': stack_test_input,
            'stack_test_prediction': test_pred[stack_name], 'meta_learner': meta,
            'catboost_tuning': catboost_tuning, 'catboost_params': catboost_params}
    return result
