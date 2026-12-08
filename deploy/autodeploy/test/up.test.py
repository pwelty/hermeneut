#!/usr/bin/env python3
"""Run actual activation with synthetic Compose; app recreation must not recreate dependencies."""
import json, os, pathlib, shutil, subprocess, tempfile, unittest

class ActivationScope(unittest.TestCase):
    def test_service_recreation_preserves_dependency_instances(self):
        source=pathlib.Path(__file__).resolve().parents[2]/'tailscale/up.sh'
        if os.environ.get('AUTODEPLOY_TEST_UP'):
            source=pathlib.Path(os.environ['AUTODEPLOY_TEST_UP'])
        with tempfile.TemporaryDirectory(prefix='autodeploy-up-') as tmp:
            t=pathlib.Path(tmp); sha='a'*40
            release=t/'app/releases'/sha; deploy=release/'deploy/tailscale'
            deploy.mkdir(parents=True); (t/'locks').mkdir(); (t/'bin').mkdir()
            # An older source tree can still back a persistent sidecar bind mount.
            for n in range(8):
                old=t/'app/releases'/(str(n)*40); old.mkdir()
                (old/'serve.json').write_text('synthetic retained bind source')
                os.utime(old,(1000+n,1000+n))
            retained=t/'app/releases'/('0'*40)/'serve.json'
            shared=t/'app/shared'; (shared/'secrets').mkdir(parents=True)
            for name in ('smb-password','metrics-token'): (shared/'secrets'/name).write_text('synthetic-only')
            (shared/'.env').write_text('FIXTURE=yes\n')
            shutil.copyfile(source,deploy/'up.sh')
            check=t/'check.sh'; check.write_text('test "$SHA" = '+sha+'\n')
            docker=t/'bin/docker'
            docker.write_text('''#!/usr/bin/env python3
import json,os,sys
from pathlib import Path
a=sys.argv[1:];root=Path(os.environ['FIXTURE_ROOT'])
with (root/'calls').open('a') as f:f.write(json.dumps(a)+'\\n')
if a[:2]==['image','inspect']:pass
elif a[0]=='inspect':print('sha256:fixture-image')
elif a[:2]==['network','inspect']:
 if os.environ.get('FIXTURE_NET'):print(os.environ['FIXTURE_NET'])
 else:raise SystemExit(1)
elif a[:2]==['compose','config']:pass
elif a[:2]==['compose','up']:
 if 'hermeneut' in a and '--no-deps' not in a:(root/'dependencies-recreated').touch()
elif a[:2]==['compose','logs']:print('Adopted fixture')
elif a[:2]==['compose','ps']:
 if '-q' in a:print('fixture-container')
 else:print('running (healthy)')
else:raise SystemExit('unexpected Docker operation')
''')
            docker.chmod(0o700)
            env={'PATH':str(t/'bin')+':/usr/local/bin:/usr/bin:/bin','HOME':str(t),'TMPDIR':str(t),
                 'AUTODEPLOY_LOCKS':str(t/'locks'),'AUTODEPLOY_LOCKED_APP':'hermeneut',
                 'HERMENEUT_CHECK':str(check),'FIXTURE_ROOT':str(t)}
            command='exec 8>"$AUTODEPLOY_LOCKS/autodeploy-hermeneut.lock"; flock -n 8; exec sh "$1" "$2"'
            r=subprocess.run(['sh','-c',command,'fixture',str(deploy/'up.sh'),sha],env=env,
                             capture_output=True,text=True,timeout=10)
            self.assertEqual(r.returncode,0,r.stdout+r.stderr)
            calls=[json.loads(l) for l in (t/'calls').read_text().splitlines()]
            app_up=[a for a in calls if a[:2]==['compose','up'] and 'hermeneut' in a]
            self.assertEqual(len(app_up),1)
            self.assertIn('--force-recreate',app_up[0])
            self.assertFalse((t/'dependencies-recreated').exists(),
                             'App force-recreate traversed Compose dependencies; --no-deps is required')
            self.assertIn('--no-deps',app_up[0])
            self.assertEqual(os.readlink(t/'app/current'),'releases/'+sha)
            self.assertTrue(retained.is_file(),
                            'Activation pruned retained source that can still back dependency bind mounts')
            # A fresh host has no network yet: nothing is pinned. A running one keeps its subnet, written once.
            self.assertNotIn('HERMENEUT_SUBNET',(shared/'.env').read_text())
            for _ in range(2):
                r=subprocess.run(['sh','-c',command,'fixture',str(deploy/'up.sh'),sha],env={**env,'FIXTURE_NET':'172.31.9.0/28'},
                                 capture_output=True,text=True,timeout=10)
                self.assertEqual(r.returncode,0,r.stdout+r.stderr)
            self.assertEqual((shared/'.env').read_text().count('HERMENEUT_SUBNET=172.31.9.0/28\n'),1)

if __name__=='__main__':unittest.main(verbosity=2)
