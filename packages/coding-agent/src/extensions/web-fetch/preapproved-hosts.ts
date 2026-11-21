/**
 * Documentation sites whose Markdown pages `web_fetch` returns as fetched, without asking a model to
 * extract from them: official language, framework, and tool documentation.
 */

const PREAPPROVED: readonly string[] = [
	"modelcontextprotocol.io",
	"docs.python.org",
	"en.cppreference.com",
	"docs.oracle.com",
	"learn.microsoft.com",
	"developer.mozilla.org",
	"go.dev",
	"pkg.go.dev",
	"php.net",
	"docs.swift.org",
	"kotlinlang.org",
	"ruby-doc.org",
	"doc.rust-lang.org",
	"typescriptlang.org",
	"react.dev",
	"angular.io",
	"vuejs.org",
	"nextjs.org",
	"expressjs.com",
	"nodejs.org",
	"bun.sh",
	"jquery.com",
	"getbootstrap.com",
	"tailwindcss.com",
	"d3js.org",
	"threejs.org",
	"redux.js.org",
	"webpack.js.org",
	"jestjs.io",
	"reactrouter.com",
	"docs.djangoproject.com",
	"flask.palletsprojects.com",
	"fastapi.tiangolo.com",
	"pandas.pydata.org",
	"numpy.org",
	"tensorflow.org",
	"pytorch.org",
	"scikit-learn.org",
	"matplotlib.org",
	"requests.readthedocs.io",
	"jupyter.org",
	"laravel.com",
	"symfony.com",
	"wordpress.org",
	"docs.spring.io",
	"hibernate.org",
	"tomcat.apache.org",
	"gradle.org",
	"maven.apache.org",
	"asp.net",
	"dotnet.microsoft.com",
	"nuget.org",
	"blazor.net",
	"reactnative.dev",
	"docs.flutter.dev",
	"developer.apple.com",
	"developer.android.com",
	"keras.io",
	"spark.apache.org",
	"huggingface.co",
	"kaggle.com",
	"mongodb.com",
	"redis.io",
	"postgresql.org",
	"dev.mysql.com",
	"sqlite.org",
	"graphql.org",
	"prisma.io",
	"docs.aws.amazon.com",
	"cloud.google.com",
	"kubernetes.io",
	"docker.com",
	"terraform.io",
	"ansible.com",
	"vercel.com/docs",
	"docs.netlify.com",
	"devcenter.heroku.com",
	"cypress.io",
	"selenium.dev",
	"docs.unity.com",
	"docs.unrealengine.com",
	"git-scm.com",
	"nginx.org",
	"httpd.apache.org",
];

/** Entries without a path match the whole host; entries with one match that path and below it. */
const HOSTS = new Set(PREAPPROVED.filter((entry) => !entry.includes("/")));
const PATH_PREFIXES = PREAPPROVED.filter((entry) => entry.includes("/")).map((entry) => {
	const slash = entry.indexOf("/");
	return { host: entry.slice(0, slash), path: entry.slice(slash) };
});

/** Whether `url` is an HTTPS page of a preapproved documentation site. A leading `www.` is ignored. */
export function isPreapprovedUrl(url: string): boolean {
	if (!URL.canParse(url)) return false;
	const parsed = new URL(url);
	if (parsed.protocol !== "https:") return false;
	const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
	if (HOSTS.has(host)) return true;
	const path = parsed.pathname.toLowerCase();
	return PATH_PREFIXES.some(
		(prefix) => prefix.host === host && (path === prefix.path || path.startsWith(`${prefix.path}/`)),
	);
}
