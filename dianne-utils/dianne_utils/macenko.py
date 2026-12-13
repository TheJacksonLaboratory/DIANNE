import os
import argparse
import tifffile
import numpy as np
from scipy import linalg

def _rgb_to_od(I):
    I = I.astype(np.float64)
    I[I == 0] = 1
    return -np.log(I / 255.0)

def get_stain_matrix(I, luminosity_threshold=0.8, angular_percentile=99):
    OD = _rgb_to_od(I).reshape(-1, 3)
    OD = OD[np.exp(-OD).mean(axis=1) < luminosity_threshold]
    if OD.shape[0] < 2:
        raise ValueError("Not enough tissue pixels to estimate stain matrix.")

    _, V = linalg.eigh(np.cov(OD.T))
    V = V[:, [2, 1]]
    V[:, 0] *= np.sign(V[0, 0]) or 1
    V[:, 1] *= np.sign(V[0, 1]) or 1

    proj = OD @ V
    phi = np.arctan2(proj[:, 1], proj[:, 0])
    min_phi = np.percentile(phi, 100 - angular_percentile)
    max_phi = np.percentile(phi, angular_percentile)

    v1 = V @ np.array([np.cos(min_phi), np.sin(min_phi)])
    v2 = V @ np.array([np.cos(max_phi), np.sin(max_phi)])
    HE = np.array([v1, v2]) if v1[0] > v2[0] else np.array([v2, v1])
    return HE / np.linalg.norm(HE, axis=1, keepdims=True)

def get_concentrations(I, stain_matrix):
    OD = _rgb_to_od(I).reshape(-1, 3)
    C, *_ = np.linalg.lstsq(stain_matrix.T, OD.T, rcond=None)
    return np.maximum(C.T, 0)

class StainNormalizer:
    def __init__(self, method='macenko', luminosity_threshold=0.8, angular_percentile=99):
        assert method.lower() == 'macenko', "Only 'macenko' is supported here."
        self.luminosity_threshold = luminosity_threshold
        self.angular_percentile = angular_percentile

    def fit(self, target):
        self.stain_matrix_target = get_stain_matrix(target, self.luminosity_threshold, self.angular_percentile)
        target_concentrations = get_concentrations(target, self.stain_matrix_target)
        self.maxC_target = np.percentile(target_concentrations, 99, axis=0).reshape((1, 2))

    def estimate(self, I):
        stain_matrix_source = get_stain_matrix(I, self.luminosity_threshold, self.angular_percentile)
        source_concentrations = get_concentrations(I, stain_matrix_source)
        maxC_source = np.percentile(source_concentrations, 99, axis=0).reshape((1, 2))
        return stain_matrix_source, maxC_source

    def transform(self, I, stain_matrix_source, maxC_source):
        source_concentrations = get_concentrations(I, np.array(stain_matrix_source))
        source_concentrations *= self.maxC_target / maxC_source
        tmp = np.dot(source_concentrations, self.stain_matrix_target)
        np.multiply(tmp, -1, out=tmp)
        np.exp(tmp, out=tmp)
        np.multiply(tmp, 255, out=tmp)
        return tmp.reshape(I.shape).astype(np.uint8)

    def transformr(self, I, stain_matrix_source, maxC_source, clip=True,
                clip_lo=(0.5, 1.0), clip_hi=(1.5, 1.5)):
        HE_s = np.array(stain_matrix_source)
        OD = _rgb_to_od(I).reshape(-1, 3)
        C = get_concentrations(I, HE_s)
        residual = OD - C @ HE_s
        ratio = self.maxC_target / maxC_source
        if clip:
            ratio = np.clip(ratio, clip_lo, clip_hi)
        C = C * ratio
        OD_new = C @ self.stain_matrix_target + residual
        out = 255 * np.exp(-OD_new)
        return np.clip(np.rint(out), 0, 255).astype(np.uint8).reshape(I.shape)

def getNormalizer(referenceImagePath=None, target='tcga', **kwargs):
    normalizer = StainNormalizer(method='macenko', **kwargs)
    if not referenceImagePath is None and os.path.isfile(referenceImagePath):
        target = tifffile.imread(referenceImagePath)
        if target.shape[0]<=4:
            target = np.moveaxis(target, 0, 2)
        target = target[:,:,:3]
        max_color = 255
        quantile = 0.95  
        v = max_color - int(np.quantile(target.ravel(), quantile))
        target[(target.astype(int) + v) > max_color] = max_color
        target[(target.astype(int) + v) <= max_color] += v
        target = target.astype(np.uint8)
        target = np.asfortranarray(target)
        print(target.shape)
        normalizer.fit(target)
        print(normalizer.stain_matrix_target)
        print(normalizer.maxC_target)
    else:
        if target == 'tcga':
            normalizer.stain_matrix_target = np.array([[0.60269127, 0.66960563, 0.43404094],
                                                    [0.07686486, 0.74684182, 0.66054454]])
            normalizer.maxC_target = np.array([[3.08156863, 1.33032939]])      
        elif target == 'stq':
            normalizer.stain_matrix_target = np.array([[0.58059271, 0.79782917, 0.16242139],
                                                    [0.02721403, 0.9904569,  0.1351093 ]])
            normalizer.maxC_target = np.array([[2.63492876, 1.47773439]])
        elif target == 'gtex':
            normalizer.stain_matrix_target = np.array([[0.56713822, 0.7412361 , 0.35905889],
                                                    [0.05657198, 0.84431116, 0.53285859]])
            normalizer.maxC_target = np.array([[3.81766797, 1.97466293]])
        else:
            normalizer.stain_matrix_target = np.array([[0.6, 0.7, 0.3],
                                                    [0.0, 0.9,  0.4]])
            normalizer.maxC_target = np.array([[3.08156863, 1.33032939]])
    return normalizer

def loadImage(inputImagePath):
    img = tifffile.imread(inputImagePath)
    if img.shape[0]<=4:
        img = np.moveaxis(img, 0, 2)
    img = img[:,:,:3]
    max_color = 255
    quantile = 0.95
    v = max_color - int(np.quantile(img[::8, ::8, :].ravel(), quantile))
    for c in range(img.shape[2]):
        img[..., c] = np.clip(img[..., c].astype(np.int16) + v, 0, max_color).astype(np.uint8)
    img = np.asfortranarray(img)
    return img

def normalizeImage(inputImagePath, referenceImagePath, target='stq'):
    img = loadImage(inputImagePath)
    normalizer = getNormalizer(referenceImagePath, target=target)
    m, c = normalizer.estimate(img)
    img = normalizer.transformr(img, m, c)
    return img
