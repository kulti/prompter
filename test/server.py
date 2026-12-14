# Static server + /__log sink for the headless end-to-end test.
import http.server, sys, os
LOG = sys.argv[2]
class H(http.server.SimpleHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers['Content-Length']))
        with open(LOG, 'ab') as f: f.write(body + b'\n')
        self.send_response(204); self.end_headers()
    def log_message(self, *a): pass
    def copyfile(self, src, dst):
        # THROTTLE=<bytes/s> slows the model download to check the progress UI.
        rate = int(os.environ.get('THROTTLE', '0'))
        if not rate or not self.path.endswith('.tar.gz'): return super().copyfile(src, dst)
        import time
        while chunk := src.read(rate // 10):
            dst.write(chunk); time.sleep(0.1)
os.chdir(os.path.join(os.path.dirname(__file__), '..'))
http.server.ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), H).serve_forever()
