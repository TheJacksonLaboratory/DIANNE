import os
import json
import sys
DIANNE = "/projects/activities/komp-histopath/USERS/domans/DIANNE"
sys.path.insert(0, f"{DIANNE}/dianne-core")
sys.path.insert(0, f"{DIANNE}/dianne-utils")
sys.path.insert(0, f"{DIANNE}/dianne-viewer")
import dianne_core
import dianne_utils as dianne
import dianne_viewer as viewer

import numpy as np
import pandas as pd

def saveAllTissueSamplesGTEX(tissue='pancreas'):
    pdir = f'/projects/activities/komp-histopath/USERS/domans/GTEX-normal-slides/results-batch-{tissue}'
    all_samples = sorted([s for s in os.listdir(pdir) if not 'pipeline' in s])
    projectDir = '/projects/activities/komp-histopath'
    infPath = f'{projectDir}/USERS/domans/subtile-inference/GTEX'
    with open(f'{infPath}/all_{tissue}_samples.txt', 'w') as tf:
        tf.write('\n'.join(all_samples))
    print(len(all_samples))
    return all_samples

def runGTEX(tissue='pancreas', load_features=False, F=2, seed=0, limit=None):

    dianne.setNotebookWidth(100)

    np.random.seed(seed)

    projectDir = '/projects/activities/komp-histopath'

    classifierPaths = f'{projectDir}/annotations/GTEX-round1/'
    if not os.path.exists(classifierPaths):
        os.makedirs(classifierPaths)

    tissues_mapping = {'kidney': ['Renal cortex',
                                'Renal medulla'],
                    'pancreas': ['Pancreas'],
                    'heart': ['Heart'],
                    'lung': ['Lung'],
                    'spleen': ['Spleen'],
                    'liver': ['Liver'],}

    df_metadata_all = pd.read_csv(f'{projectDir}/USERS/domans/GTEX-normal-slides/gtex-histology-merged.csv', index_col=0)

    wh = df_metadata_all['PrimaryAnatomicStructures'].isin(tissues_mapping[tissue])
    df_metadata = df_metadata_all.loc[wh].copy()
    other_cols = [c for c in df_metadata.columns if c not in ["Pathology Categories", "Pathology Notes"]]
    new_order = other_cols[:2] + ["Pathology Categories", "Pathology Notes"] + other_cols[2:]
    df_metadata = df_metadata[new_order]
    df_metadata = df_metadata.drop(['SpecimenDetailedDescription', 'SeriesInstanceUID', 'crdc_series_uuid', 'PathologyNotes', 'pindex'], axis=1)

    dataPath = f'{projectDir}/USERS/domans/GTEX-normal-slides/results-batch-{tissue}/'

    fname = f'/projects/activities/komp-histopath/annotations/selected-100-GTEX-{tissue}.txt'

    if not os.path.isfile(fname):
        all_samples = sorted([s for s in os.listdir(dataPath) if not 'pipeline' in s])
        se = df_metadata['Age Bracket']
        ub = sorted(se.unique())
        Ntot = 100
        N = 1 + (Ntot // len(ub))
        samples = []
        for b in ub:
            sl_ = set(df_metadata.index[se == b])
            d = pd.DataFrame({'s': [s for s in all_samples if s.split('.oid')[0] in sl_]})
            d['slide'] = d.s.str.split('.oid').str[0]
            d = d.sample(frac=1)
            d['r'] = d.groupby('slide').cumcount()
            samples += sorted(d.sort_values('r', kind='stable').s[:N])
        samples = sorted(np.random.choice(samples, Ntot, replace=False).tolist())
        with open(fname, 'w') as tf:
            tf.write('\n'.join(samples))
    else:
        with open(fname, 'r') as tf:
            samples = tf.read().split('\n')

    if limit is not None:
        samples = samples[:limit]

    sample_metadata = {s: df_metadata.loc[s.split('.oid')[0]].to_dict() for s in samples}

    print(f"Loading data from {len({s.split('.oid')[0] for s in samples})} slides")

    return viewer.viewSTQkomp(dataPath, samples, load_features=load_features, F=F, classifierPaths=classifierPaths,
                            save_path=classifierPaths, sample_metadata=sample_metadata, mpp=0.5, username='auto')

def runKOMP(tissue='pancreas', load_features=False, F=1, seed=0, limit=None, Ntot=100):

    dianne.setNotebookWidth(100)

    np.random.seed(seed)

    projectDir = '/projects/activities/komp-histopath'

    classifierPaths = f'{projectDir}/annotations/KOMP-round1/'
    if not os.path.exists(classifierPaths):
        os.makedirs(classifierPaths)

    all_slide_metadata = pd.read_csv(f'{projectDir}/USERS/domans/dev-komp/combined_cleaned_metadata.tsv', sep='\t', index_col=0).iloc[:]
    all_slide_metadata.index = all_slide_metadata.index.str.replace('.ndpi', '')

    pa = '/projects/activities/kappsen-tmc/USERS/domans/differential-annotator-dev/DIANNE/scripts/dev/labels/auto-labels.json'
    with open(pa, 'rb') as tf:
        labels = json.loads(tf.read())

    all_tissue_samples = sorted([s for s in labels.keys() if (tissue in labels[s])])
    print(len(all_tissue_samples))

    dataPath = f'{projectDir}/results-STQ-KOMP-all/'

    fname = f'/projects/activities/komp-histopath/annotations/selected-{Ntot}-KOMP-{tissue}.txt'
    if not os.path.isfile(fname):
        samples = sorted(np.random.choice(all_tissue_samples, Ntot, replace=False).tolist())
        with open(fname, 'w') as tf:
            tf.write('\n'.join(samples))
    else:
        with open(fname, 'r') as tf:
            samples = tf.read().split('\n')

    if limit is not None:
        samples = samples[:limit]


    used_slides = set([s.split('.oid')[0] for s in samples])
    dict_sel_slide_metadata = {k.split('.ndpi')[0]: v for k, v in all_slide_metadata.reindex(used_slides).fillna('NA').T.to_dict().items()}
    sample_metadata = {s: dict_sel_slide_metadata[sl] for s in samples if (sl:=s.split('.oid')[0]) in dict_sel_slide_metadata.keys()}

    print(f"Loading data from {len(used_slides)} slides")

    return viewer.viewSTQkomp(dataPath, samples, load_features=load_features, F=F, classifierPaths=classifierPaths, body_overlap=0.01,
                            save_path=classifierPaths, sample_metadata=sample_metadata, mpp=0.5, username='auto')
