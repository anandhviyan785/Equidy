// A separate file because the Content-Security-Policy blocks inline scripts.
document.getElementById("retry").addEventListener("click", () => location.reload());
window.addEventListener("online", () => location.reload());
