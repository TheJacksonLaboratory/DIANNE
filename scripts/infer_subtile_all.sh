#!/bin/bash --login
#SBATCH -p gpu_a100_mig
#SBATCH -q gpu_inference
#SBATCH --gres=gpu:1
#SBATCH -c 10
#SBATCH -t 06:00:00
#SBATCH --mem=180G
#SBATCH --ntasks=1
#SBATCH --export=ALL
#SBATCH --array=2-2
####SBATCH --array=0-5

cd $SLURM_SUBMIT_DIR
export PYTHONBUFFERED=1

container="/projects/chuang-lab/USERS/domans/containers/mtimm-python-v2.sif"
script="/projects/activities/komp-histopath/USERS/domans/DIANNE/scripts/infer_subtile_all_v2.py"

clfIndex=$SLURM_ARRAY_TASK_ID
singularity exec --nv -B /projects/ $container \
    python $script \
    --clfIndex $clfIndex \
    --cpus 10
